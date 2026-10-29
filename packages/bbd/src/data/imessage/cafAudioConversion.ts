import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Logger } from "../../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    openOwnerOnlyFile,
    removeOwnerOnlyFile,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../../core/safeError";
import { runAppleToolInSandbox } from "./appleToolSandbox";
import { CONVERTED_CAF_MIME_TYPE } from "./cafAudio";

/**
 * Converts iPhone voice messages (Core Audio Format, usually Opus inside) to AAC in an MPEG-4 file
 * (.m4a) that Android's media players can play, using macOS's built-in `/usr/bin/afconvert`
 * (`afconvert -f m4af -d aac <in> <out>`, as upstream BlueBubbles does). For a voice message the
 * default AAC bitrate matches the source (checked: a 50 s, 32 kbit/s Opus memo became 32 kbit/s AAC,
 * about 2% larger), so the attachment list's `totalBytes` (the stored CAF size) stays a fair hint.
 *
 * The verified source descriptor is first copied into a private temp folder, and afconvert reads
 * that copy, so the bytes converted are exactly the bytes the cache key describes even if the
 * stored file is replaced meanwhile. afconvert runs inside the same deny-by-default sandbox as sips
 * (appleToolSandbox.ts), through execFile with an argument array (no shell), with a timeout and an
 * output check. Results are kept in a bounded owner-only cache keyed by attachment guid plus the
 * source file's identity, size and modification time; a file that cannot be converted is remembered
 * for a short time so it does not rerun afconvert on every request.
 */

export interface AfconvertExecutionOptions {
    readonly timeoutMs: number;
    readonly maxBuffer: number;
    /** The one file afconvert may read inside its sandbox. */
    readonly inputPath: string;
    /** The one folder afconvert may write inside its sandbox. */
    readonly outputDirectory: string;
}

/** Injected seam over afconvert. `args` is passed to execFile as an array; there is no shell. */
export type AfconvertRunner = (args: readonly string[], options: AfconvertExecutionOptions) => Promise<void>;

const realAfconvert: AfconvertRunner = async (args, options) => {
    await runAppleToolInSandbox({
        tool: "/usr/bin/afconvert",
        args,
        inputPath: options.inputPath,
        outputDirectory: options.outputDirectory,
        timeoutMs: options.timeoutMs,
        maxBuffer: options.maxBuffer
    });
};

export interface CafAudioConverterOptions {
    afconvert?: AfconvertRunner;
    timeoutMs?: number;
    /** Larger sources are not converted. */
    maxSourceBytes?: number;
    /** A larger result is discarded. */
    maxOutputBytes?: number;
    maxCacheBytes?: number;
    maxCacheEntries?: number;
    maxCacheAgeMs?: number;
    /** How long a source that failed to convert is answered "unconvertible" without a new run. */
    failureMemoMs?: number;
    /** How often the cache is pruned by age and size even when nothing new is converted. */
    pruneIntervalMs?: number;
    maxConcurrent?: number;
    /** At most this many failure memos are kept; the oldest is dropped first. */
    maxFailureMemos?: number;
    /** Conversions waiting for a slot beyond this many are answered "busy". */
    maxQueued?: number;
    now?: () => number;
}

/** A verified converted file. The caller owns `fd` and must close it (or hand it to a stream). */
export interface ConvertedAudio {
    fd: number;
    size: number;
    mimeType: typeof CONVERTED_CAF_MIME_TYPE;
}

/**
 * Why no converted file is available: too many conversions at once ("busy"), a failure that may
 * pass (timeout, sandbox, disk, a source that changed while copied: "transient"), or afconvert
 * rejected this file ("unconvertible", remembered for a while).
 */
export interface ConversionFailure {
    failure: "busy" | "transient" | "unconvertible";
}

export function isConversionFailure(result: ConvertedAudio | ConversionFailure): result is ConversionFailure {
    return "failure" in result;
}

const DEFAULTS = {
    timeoutMs: 30_000,
    maxSourceBytes: 64 * 1024 * 1024,
    maxOutputBytes: 128 * 1024 * 1024,
    maxCacheBytes: 256 * 1024 * 1024,
    maxCacheEntries: 1_000,
    maxCacheAgeMs: 30 * 24 * 60 * 60 * 1000,
    failureMemoMs: 10 * 60 * 1000,
    maxFailureMemos: 1_000,
    pruneIntervalMs: 60 * 60 * 1000,
    maxConcurrent: 2,
    maxQueued: 32
} as const;
const AFCONVERT_MAX_BUFFER = 1024 * 1024;
const INPUT_FILE_NAME = "in.caf";
const OUTPUT_FILE_NAME = "out.m4a";
const TEMP_PREFIX = ".tmp-";
const CACHE_SUFFIX = ".m4a";
const COPY_CHUNK_BYTES = 64 * 1024;
/** A temp folder this old belongs to no running conversion (the timeout is far shorter). */
const STALE_TEMP_MS = 10 * 60 * 1000;

type Outcome = "converted" | ConversionFailure["failure"];

export class CafAudioConverter {
    readonly #logger: Logger;
    readonly #cacheDirectory: string;
    readonly #afconvert: AfconvertRunner;
    readonly #limits: Required<Omit<CafAudioConverterOptions, "afconvert" | "now">>;
    readonly #now: () => number;
    /** One conversion per cache entry; concurrent requests for it share the result. */
    readonly #inFlight = new Map<string, Promise<Outcome>>();
    /** Cache entry name -> time until which that source is answered "unconvertible". */
    readonly #failures = new Map<string, number>();
    #lastPrune = Number.NEGATIVE_INFINITY;
    #active = 0;
    readonly #waiters: (() => void)[] = [];

    constructor(logger: Logger, cacheDirectory: string, options: CafAudioConverterOptions = {}) {
        this.#logger = logger.child({ component: "CafAudioConverter" });
        this.#cacheDirectory = cacheDirectory;
        this.#afconvert = options.afconvert ?? realAfconvert;
        this.#now = options.now ?? Date.now;
        this.#limits = {
            timeoutMs: options.timeoutMs ?? DEFAULTS.timeoutMs,
            maxSourceBytes: options.maxSourceBytes ?? DEFAULTS.maxSourceBytes,
            maxOutputBytes: options.maxOutputBytes ?? DEFAULTS.maxOutputBytes,
            maxCacheBytes: options.maxCacheBytes ?? DEFAULTS.maxCacheBytes,
            maxCacheEntries: options.maxCacheEntries ?? DEFAULTS.maxCacheEntries,
            maxCacheAgeMs: options.maxCacheAgeMs ?? DEFAULTS.maxCacheAgeMs,
            failureMemoMs: options.failureMemoMs ?? DEFAULTS.failureMemoMs,
            maxFailureMemos: options.maxFailureMemos ?? DEFAULTS.maxFailureMemos,
            pruneIntervalMs: options.pruneIntervalMs ?? DEFAULTS.pruneIntervalMs,
            maxConcurrent: options.maxConcurrent ?? DEFAULTS.maxConcurrent,
            maxQueued: options.maxQueued ?? DEFAULTS.maxQueued
        };
    }

    /**
     * Return the converted copy of a verified CAF attachment, converting it on a cache miss.
     * `source.fd` is the verified descriptor: it supplies both the cache key and the bytes
     * converted, and must stay open until this settles. Never throws.
     */
    async convert(guid: string, source: { fd: number }): Promise<ConvertedAudio | ConversionFailure> {
        try {
            const stats = fs.fstatSync(source.fd, { bigint: true });
            if (!stats.isFile() || stats.size <= 0n || stats.size > BigInt(this.#limits.maxSourceBytes)) {
                return { failure: "unconvertible" };
            }
            const cacheName = cacheFileName(guid, stats);
            const directory = ensureOwnerOnlyDirectory(this.#cacheDirectory);
            this.#pruneIfDue(directory);

            const cached = this.#openCached(directory, cacheName);
            if (cached) return cached;
            const failedUntil = this.#failures.get(cacheName);
            if (failedUntil !== undefined) {
                if (failedUntil > this.#now()) return { failure: "unconvertible" };
                this.#failures.delete(cacheName);
            }

            let pending = this.#inFlight.get(cacheName);
            if (!pending) {
                pending = this.#convertToCache(directory, cacheName, source.fd, stats).finally(() => {
                    this.#inFlight.delete(cacheName);
                });
                this.#inFlight.set(cacheName, pending);
            }
            const outcome = await pending;
            if (outcome !== "converted") return { failure: outcome };
            return this.#openCached(directory, cacheName) ?? { failure: "unconvertible" };
        } catch (error) {
            this.#logger.debug(`audio conversion unavailable; result=failed; ${formatSafeErrorMetadata(error)}`);
            return { failure: "unconvertible" };
        }
    }

    /** Return the cached converted copy without converting (HEAD, metadata), or null. Never throws. */
    cached(guid: string, source: { fd: number }): ConvertedAudio | null {
        try {
            const stats = fs.fstatSync(source.fd, { bigint: true });
            if (!stats.isFile()) return null;
            const directory = ensureOwnerOnlyDirectory(this.#cacheDirectory);
            this.#pruneIfDue(directory);
            return this.#openCached(directory, cacheFileName(guid, stats));
        } catch {
            return null;
        }
    }

    /** Open a cache entry, refreshing its last-used time, or null when absent or unusable. */
    #openCached(directory: OwnerOnlyDirectory, cacheName: string): ConvertedAudio | null {
        const opened = openOwnerOnlyFile(directory, cacheName);
        if (!opened) return null;
        if (!this.#isUsableOutput(opened.fd, opened.stats.size)) {
            closeQuietly(opened.fd);
            removeOwnerOnlyFile(directory, cacheName);
            return null;
        }
        try {
            const now = new Date(this.#now());
            fs.futimesSync(opened.fd, now, now);
        } catch {
            // Last-used time only orders eviction; a stale time is harmless.
        }
        return { fd: opened.fd, size: Number(opened.stats.size), mimeType: CONVERTED_CAF_MIME_TYPE };
    }

    #isUsableOutput(fd: number, size: bigint): boolean {
        if (size <= 0n || size > BigInt(this.#limits.maxOutputBytes)) return false;
        // An MPEG-4 file starts with its ftyp box; the download route checks the brand again.
        const head = Buffer.alloc(8);
        try {
            return fs.readSync(fd, head, 0, head.length, 0) === head.length && head.toString("latin1", 4, 8) === "ftyp";
        } catch {
            return false;
        }
    }

    async #convertToCache(
        directory: OwnerOnlyDirectory,
        cacheName: string,
        sourceFd: number,
        sourceStats: fs.BigIntStats
    ): Promise<Outcome> {
        const release = await this.#acquire();
        if (release === null) {
            this.#logger.debug("audio conversion unavailable; result=busy; code=EBUSY");
            return "busy";
        }
        let tempPath: string | undefined;
        try {
            tempPath = fs.mkdtempSync(path.join(directory.path, TEMP_PREFIX));
            const temp = ensureOwnerOnlyDirectory(tempPath);
            const inputPath = path.join(temp.path, INPUT_FILE_NAME);
            await copyExactSnapshot(sourceFd, sourceStats, inputPath);

            const outputPath = path.join(temp.path, OUTPUT_FILE_NAME);
            await this.#afconvert(["-f", "m4af", "-d", "aac", inputPath, outputPath], {
                timeoutMs: this.#limits.timeoutMs,
                maxBuffer: AFCONVERT_MAX_BUFFER,
                inputPath,
                outputDirectory: temp.path
            });

            const output = openOwnerOnlyFile(temp, OUTPUT_FILE_NAME);
            if (!output) {
                throw Object.assign(new Error("afconvert did not create an output file"), { code: REJECTED_OUTPUT });
            }
            try {
                if (!this.#isUsableOutput(output.fd, output.stats.size)) {
                    throw Object.assign(new Error("afconvert output is not a usable MPEG-4 audio file"), {
                        code: REJECTED_OUTPUT
                    });
                }
            } finally {
                closeQuietly(output.fd);
            }

            assertOwnerOnlyDirectory(temp);
            assertOwnerOnlyDirectory(directory);
            fs.renameSync(outputPath, path.join(directory.path, cacheName));
            this.#prune(directory, cacheName);
            return "converted";
        } catch (error) {
            // Only afconvert's own rejection of this file is remembered. A timeout, a sandbox that
            // could not start, a full disk or a source that changed while copied may pass, so the
            // client gets a retryable answer and the next request tries again.
            if (!isAfconvertRejection(error)) {
                this.#logger.debug(`audio conversion failed; result=transient; ${formatSafeErrorMetadata(error)}`);
                return "transient";
            }
            this.#logger.debug(`audio conversion failed; result=rejected; ${formatSafeErrorMetadata(error)}`);
            this.#rememberFailure(cacheName);
            return "unconvertible";
        } finally {
            if (tempPath !== undefined) {
                try {
                    fs.rmSync(tempPath, { recursive: true, force: true });
                } catch {
                    // A leftover temp folder is removed by a later prune.
                }
            }
            release();
        }
    }

    #rememberFailure(cacheName: string): void {
        this.#failures.delete(cacheName);
        this.#failures.set(cacheName, this.#now() + this.#limits.failureMemoMs);
        // Maps iterate in insertion order, so the first key is the oldest memo.
        while (this.#failures.size > this.#limits.maxFailureMemos) {
            const oldest = this.#failures.keys().next().value;
            if (oldest === undefined) break;
            this.#failures.delete(oldest);
        }
    }

    /** Prune by age and size at first use and then at most once per interval, conversions or not. */
    #pruneIfDue(directory: OwnerOnlyDirectory): void {
        const now = this.#now();
        if (now - this.#lastPrune < this.#limits.pruneIntervalMs) return;
        this.#lastPrune = now;
        this.#prune(directory, null);
    }

    /**
     * Keep the cache within its entry, byte and age bounds, evicting least recently used entries
     * first, and remove temp folders no conversion owns. `keep` (the entry just written) stays.
     */
    #prune(directory: OwnerOnlyDirectory, keep: string | null): void {
        const now = this.#now();
        const entries: { name: string; size: number; usedAt: number }[] = [];
        let names: fs.Dirent[];
        try {
            names = fs.readdirSync(directory.path, { withFileTypes: true });
        } catch (error) {
            this.#logger.debug(`audio cache cleanup incomplete; result=retained; ${formatSafeErrorMetadata(error)}`);
            return;
        }
        for (const entry of names) {
            const entryPath = path.join(directory.path, entry.name);
            try {
                const stats = fs.lstatSync(entryPath);
                if (entry.name.startsWith(TEMP_PREFIX) && stats.isDirectory()) {
                    if (now - stats.mtimeMs > STALE_TEMP_MS) fs.rmSync(entryPath, { recursive: true, force: true });
                } else if (entry.name.endsWith(CACHE_SUFFIX) && stats.isFile()) {
                    entries.push({ name: entry.name, size: stats.size, usedAt: stats.mtimeMs });
                }
            } catch {
                // An entry that vanished or cannot be read is skipped; the next prune retries.
            }
        }
        entries.sort((a, b) => b.usedAt - a.usedAt);
        let bytes = 0;
        let count = 0;
        for (const entry of entries) {
            const retained =
                entry.name === keep ||
                (count + 1 <= this.#limits.maxCacheEntries &&
                    bytes + entry.size <= this.#limits.maxCacheBytes &&
                    now - entry.usedAt <= this.#limits.maxCacheAgeMs);
            if (retained) {
                bytes += entry.size;
                count++;
                continue;
            }
            try {
                removeOwnerOnlyFile(directory, entry.name);
            } catch (error) {
                this.#logger.debug(
                    `audio cache cleanup incomplete; result=retained; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
    }

    async #acquire(): Promise<(() => void) | null> {
        if (this.#active >= this.#limits.maxConcurrent) {
            if (this.#waiters.length >= this.#limits.maxQueued) return null;
            await new Promise<void>(resolve => this.#waiters.push(resolve));
        } else {
            this.#active++;
        }
        let held = true;
        return () => {
            if (!held) return;
            held = false;
            const next = this.#waiters.shift();
            // Hand the slot straight to the next waiter; otherwise free it.
            if (next) next();
            else this.#active--;
        };
    }
}

/** The cache entry name: a hash of the guid and the source file's identity, size and mtime. */
function cacheFileName(guid: string, stats: fs.BigIntStats): string {
    const key = ["caf-m4a-v1", guid, stats.dev, stats.ino, stats.size, stats.mtimeNs].join("\0");
    return `${crypto.createHash("sha256").update(key).digest("hex").slice(0, 40)}${CACHE_SUFFIX}`;
}

/** Error code for an afconvert run that exited 0 but left no usable MPEG-4 file. */
const REJECTED_OUTPUT = "EAFCONVERT_OUTPUT";

/**
 * True when afconvert itself rejected the file: it exited with a non-zero status on its own (not
 * killed by the timeout), or it exited 0 without a usable .m4a. Everything else is transient.
 */
function isAfconvertRejection(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const { code, killed, signal } = error as { code?: unknown; killed?: unknown; signal?: unknown };
    if (code === REJECTED_OUTPUT) return true;
    return typeof code === "number" && code !== 0 && killed !== true && (signal === null || signal === undefined);
}

const readFromDescriptor = promisify(fs.read);
const statDescriptor = promisify(fs.fstat);

/**
 * Copy exactly the descriptor's `expected.size` bytes into a new private file, off the main thread,
 * and fail (code EIO, transient) if the source changed while it was read, so the converted bytes
 * always match the cache key.
 */
async function copyExactSnapshot(sourceFd: number, expected: fs.BigIntStats, targetPath: string): Promise<void> {
    const total = Number(expected.size);
    const target = await fs.promises.open(targetPath, "wx", 0o600);
    try {
        const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        let offset = 0;
        while (offset < total) {
            const { bytesRead } = await readFromDescriptor(
                sourceFd,
                buffer,
                0,
                Math.min(buffer.length, total - offset),
                offset
            );
            if (bytesRead === 0) break;
            await target.write(buffer, 0, bytesRead, offset);
            offset += bytesRead;
        }
        if (offset !== total)
            throw Object.assign(new Error("voice message shrank while it was copied"), { code: "EIO" });
    } finally {
        await target.close();
    }
    const after = await statDescriptor(sourceFd, { bigint: true });
    if (after.size !== expected.size || after.mtimeNs !== expected.mtimeNs) {
        throw Object.assign(new Error("voice message changed while it was copied"), { code: "EIO" });
    }
}

function closeQuietly(fd: number): void {
    try {
        fs.closeSync(fd);
    } catch {
        // Nothing useful to do; the descriptor is not handed out.
    }
}

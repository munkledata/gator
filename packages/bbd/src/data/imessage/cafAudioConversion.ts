import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
 * about 2% larger), so the attachment list's `totalBytes` stays a fair size hint.
 *
 * afconvert runs inside the same deny-by-default sandbox as sips (appleToolSandbox.ts), through
 * execFile with an argument array (no shell), a timeout and an output-size check. Results are kept
 * in a bounded owner-only cache keyed by attachment guid plus the source file's identity, size and
 * modification time, so a changed file is converted again. Any failure returns null and the caller
 * serves the original file.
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
    /** Larger sources are served as they are. */
    maxSourceBytes?: number;
    /** A larger result is discarded and the original served. */
    maxOutputBytes?: number;
    maxCacheBytes?: number;
    maxCacheEntries?: number;
    maxCacheAgeMs?: number;
    maxConcurrent?: number;
    /** Conversions waiting for a slot beyond this many are served the original instead. */
    maxQueued?: number;
    now?: () => number;
}

/** A verified converted file. The caller owns `fd` and must close it (or hand it to a stream). */
export interface ConvertedAudio {
    fd: number;
    size: number;
    mimeType: typeof CONVERTED_CAF_MIME_TYPE;
}

const DEFAULTS = {
    timeoutMs: 30_000,
    maxSourceBytes: 64 * 1024 * 1024,
    maxOutputBytes: 128 * 1024 * 1024,
    maxCacheBytes: 256 * 1024 * 1024,
    maxCacheEntries: 1_000,
    maxCacheAgeMs: 30 * 24 * 60 * 60 * 1000,
    maxConcurrent: 2,
    maxQueued: 32
} as const;
const AFCONVERT_MAX_BUFFER = 1024 * 1024;
const OUTPUT_FILE_NAME = "out.m4a";
const TEMP_PREFIX = ".tmp-";
const CACHE_SUFFIX = ".m4a";
/** A temp folder this old belongs to no running conversion (the timeout is far shorter). */
const STALE_TEMP_MS = 10 * 60 * 1000;

export class CafAudioConverter {
    readonly #logger: Logger;
    readonly #cacheDirectory: string;
    readonly #afconvert: AfconvertRunner;
    readonly #limits: Required<Omit<CafAudioConverterOptions, "afconvert" | "now">>;
    readonly #now: () => number;
    /** One conversion per cache entry; concurrent requests for it share the result. */
    readonly #inFlight = new Map<string, Promise<boolean>>();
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
            maxConcurrent: options.maxConcurrent ?? DEFAULTS.maxConcurrent,
            maxQueued: options.maxQueued ?? DEFAULTS.maxQueued
        };
    }

    /**
     * Return the converted copy of a verified CAF attachment, converting it on a cache miss, or
     * null to serve the original. `source.fd` is the verified descriptor (used for the cache key);
     * afconvert reads `source.path`, as sips does for image transforms. Never throws.
     */
    async convert(guid: string, source: { path: string; fd: number }): Promise<ConvertedAudio | null> {
        try {
            const stats = fs.fstatSync(source.fd, { bigint: true });
            if (!stats.isFile() || stats.size <= 0n || stats.size > BigInt(this.#limits.maxSourceBytes)) return null;
            const cacheName = cacheFileName(guid, stats);
            const directory = ensureOwnerOnlyDirectory(this.#cacheDirectory);

            const cached = this.#openCached(directory, cacheName);
            if (cached) return cached;

            let pending = this.#inFlight.get(cacheName);
            if (!pending) {
                pending = this.#convertToCache(directory, cacheName, source.path).finally(() => {
                    this.#inFlight.delete(cacheName);
                });
                this.#inFlight.set(cacheName, pending);
            }
            if (!(await pending)) return null;
            return this.#openCached(directory, cacheName);
        } catch (error) {
            this.#logger.debug(`audio conversion unavailable; result=fallback; ${formatSafeErrorMetadata(error)}`);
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

    async #convertToCache(directory: OwnerOnlyDirectory, cacheName: string, inputPath: string): Promise<boolean> {
        const release = await this.#acquire();
        if (release === null) {
            this.#logger.debug("audio conversion unavailable; result=fallback; code=EBUSY");
            return false;
        }
        let tempPath: string | undefined;
        try {
            tempPath = fs.mkdtempSync(path.join(directory.path, TEMP_PREFIX));
            const temp = ensureOwnerOnlyDirectory(tempPath);
            const outputPath = path.join(temp.path, OUTPUT_FILE_NAME);
            await this.#afconvert(["-f", "m4af", "-d", "aac", inputPath, outputPath], {
                timeoutMs: this.#limits.timeoutMs,
                maxBuffer: AFCONVERT_MAX_BUFFER,
                inputPath,
                outputDirectory: temp.path
            });

            const output = openOwnerOnlyFile(temp, OUTPUT_FILE_NAME);
            if (!output) throw Object.assign(new Error("afconvert did not create an output file"), { code: "ENOENT" });
            try {
                if (!this.#isUsableOutput(output.fd, output.stats.size)) {
                    throw Object.assign(new Error("afconvert output is not a usable MPEG-4 audio file"), {
                        code: "EINVAL"
                    });
                }
            } finally {
                closeQuietly(output.fd);
            }

            assertOwnerOnlyDirectory(temp);
            assertOwnerOnlyDirectory(directory);
            fs.renameSync(outputPath, path.join(directory.path, cacheName));
            this.#prune(directory, cacheName);
            return true;
        } catch (error) {
            this.#logger.debug(`audio conversion failed; result=fallback; ${formatSafeErrorMetadata(error)}`);
            return false;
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

    /**
     * Keep the cache within its entry, byte and age bounds, evicting least recently used entries
     * first, and remove temp folders no conversion owns. `keep` (the entry just written) stays.
     */
    #prune(directory: OwnerOnlyDirectory, keep: string): void {
        const now = this.#now();
        const entries: { name: string; size: number; usedAt: number }[] = [];
        for (const entry of fs.readdirSync(directory.path, { withFileTypes: true })) {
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

function closeQuietly(fd: number): void {
    try {
        fs.closeSync(fd);
    } catch {
        // Nothing useful to do; the descriptor is not handed out.
    }
}

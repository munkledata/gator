import fs from "node:fs";
import path from "node:path";
import type {
    FindMyKeyImportResult as SharedFindMyKeyImportResult,
    FindMyKeysStatus as SharedFindMyKeysStatus,
    FindMyKeyStatus as SharedFindMyKeyStatus,
    ImportFindMyKeysResult as SharedImportFindMyKeysResult
} from "@bluebubbles/admin-contract";
import {
    ensureOwnerOnlyDirectory,
    readFileDescriptorBufferBounded,
    readOwnerOnlyFileBuffer,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import { parsePlistBuffer, extractSymmetricKey } from "./decrypt/plistUtils";
import { FIND_MY_KEYS_DIR } from "./paths";

export type FindMyKeyType = keyof SharedFindMyKeysStatus;

/** Canonical file names for each key, as produced by findmy-key-extractor. */
export const FIND_MY_KEY_FILES: Record<FindMyKeyType, string> = {
    LocalStorage: "LocalStorage.key",
    FMIP: "FMIPDataManager.bplist",
    FMF: "FMFDataManager.bplist"
};

export type FindMyKeyStatus = SharedFindMyKeyStatus;
export type FindMyKeysStatus = SharedFindMyKeysStatus;
export type KeyImportResult = SharedFindMyKeyImportResult;

const MAX_IMPORTED_KEY_FILE_BYTES = 4 * 1024 * 1024;
const FIND_MY_MATERIAL_FILE = "findmy-material.json";
// Three maximum-size values encode to 16,777,224 base64 bytes; the fixed JSON envelope adds
// 50 bytes. A 17 MiB ceiling is deliberately simple and leaves bounded format headroom.
const MAX_FIND_MY_MATERIAL_RECORD_BYTES = 17 * 1024 * 1024;
const MAX_ENCODED_KEY_FILE_BYTES = 4 * Math.ceil(MAX_IMPORTED_KEY_FILE_BYTES / 3);
const FIND_MY_KEY_TYPES = ["LocalStorage", "FMIP", "FMF"] as const;

type StoredFindMyMaterial = Record<FindMyKeyType, Buffer | null>;

function invalidStoredMaterial(): Error {
    return new Error("Stored Find My material is invalid.");
}

function ownStoredMaterialValue(record: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function decodeCanonicalBase64(value: string): Buffer {
    if (value.length > MAX_ENCODED_KEY_FILE_BYTES || value.length % 4 !== 0) {
        throw invalidStoredMaterial();
    }

    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    for (let index = 0; index < value.length - padding; index++) {
        const code = value.charCodeAt(index);
        const base64Character =
            (code >= 0x41 && code <= 0x5a) ||
            (code >= 0x61 && code <= 0x7a) ||
            (code >= 0x30 && code <= 0x39) ||
            code === 0x2b ||
            code === 0x2f;
        if (!base64Character) throw invalidStoredMaterial();
    }
    for (let index = value.length - padding; index < value.length; index++) {
        if (value.charCodeAt(index) !== 0x3d) throw invalidStoredMaterial();
    }

    const decoded = Buffer.from(value, "base64");
    if (
        decoded.length > MAX_IMPORTED_KEY_FILE_BYTES ||
        decoded.toString("base64") !== value
    ) {
        throw invalidStoredMaterial();
    }
    return decoded;
}

function parseStoredMaterial(contents: Buffer): StoredFindMyMaterial {
    try {
        const value: unknown = JSON.parse(contents.toString("utf8"));
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            throw invalidStoredMaterial();
        }
        const expectedKeys = ["version", ...FIND_MY_KEY_TYPES];
        const keys = Object.keys(value);
        if (
            keys.length !== expectedKeys.length ||
            !expectedKeys.every(key => Object.prototype.hasOwnProperty.call(value, key)) ||
            ownStoredMaterialValue(value, "version") !== 1
        ) {
            throw invalidStoredMaterial();
        }

        const decodeStoredMaterialValue = (type: FindMyKeyType): Buffer | null => {
            const encoded = ownStoredMaterialValue(value, type);
            if (encoded === null) return null;
            if (typeof encoded === "string") return decodeCanonicalBase64(encoded);
            throw invalidStoredMaterial();
        };
        return {
            LocalStorage: decodeStoredMaterialValue("LocalStorage"),
            FMIP: decodeStoredMaterialValue("FMIP"),
            FMF: decodeStoredMaterialValue("FMF")
        };
    } catch {
        throw invalidStoredMaterial();
    }
}

function serializeStoredMaterial(material: StoredFindMyMaterial): string {
    const serialized = JSON.stringify({
        version: 1,
        LocalStorage: material.LocalStorage?.toString("base64") ?? null,
        FMIP: material.FMIP?.toString("base64") ?? null,
        FMF: material.FMF?.toString("base64") ?? null
    });
    if (Buffer.byteLength(serialized) > MAX_FIND_MY_MATERIAL_RECORD_BYTES) {
        throw new Error("Stored Find My material is too large.");
    }
    return serialized;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

/**
 * Read one user-selected extractor file through a single descriptor. Validation and persistence
 * consume these exact bytes, so replacing the source name after validation cannot make us copy a
 * different file. The source is never chmodded or otherwise modified.
 */
function readImportSource(filePath: string): Buffer | null {
    let pathStats: fs.BigIntStats;
    try {
        pathStats = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    if (!pathStats.isFile() || pathStats.isSymbolicLink() || pathStats.nlink !== 1n) {
        throw new Error("Find My import source is not a regular single-link file");
    }
    if (pathStats.size > BigInt(MAX_IMPORTED_KEY_FILE_BYTES)) {
        throw new Error("Find My import source is too large");
    }

    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for Find My key import");
    }
    if (typeof fs.constants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for Find My key import");
    }
    const fd = fs.openSync(
        filePath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (
            !opened.isFile() ||
            opened.isSymbolicLink() ||
            opened.nlink !== 1n ||
            opened.dev !== pathStats.dev ||
            opened.ino !== pathStats.ino
        ) {
            throw new Error("Find My import source changed identity while it was opened");
        }
        if (opened.size > BigInt(MAX_IMPORTED_KEY_FILE_BYTES)) {
            throw new Error("Find My import source is too large");
        }
        return readFileDescriptorBufferBounded(fd, MAX_IMPORTED_KEY_FILE_BYTES);
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Loads, validates, caches, and imports the three Find My decryption keys. Ported/adapted from
 * upstream PR #810 (no `Server()`/`FileSystem` singletons — reads from {@link FIND_MY_KEYS_DIR}).
 *
 * Keys are derived from the user's iCloud account and are stable across reboots, so they only need
 * to be imported once (via the Gator settings UI).
 */
export class FindMyKeyManager {
    readonly #directoryPath: string;
    readonly #parsePlist: (buffer: Buffer) => Promise<unknown>;
    /**
     * Loaded buffers are trusted snapshots. Cache hits deliberately do not reopen disk; import
     * invalidates the cache before committing, and out-of-band file changes require clearCache().
     */
    #cache: Partial<Record<FindMyKeyType, Buffer>> = {};
    #cacheGeneration = 0;
    static readonly #defaultInstance = new FindMyKeyManager(FIND_MY_KEYS_DIR);

    /** `parsePlist` is injectable so a test can hold one parse open. */
    constructor(
        directoryPath = FIND_MY_KEYS_DIR,
        parsePlist: (buffer: Buffer) => Promise<unknown> = parsePlistBuffer
    ) {
        this.#directoryPath = path.resolve(directoryPath);
        this.#parsePlist = parsePlist;
    }

    private directory(): OwnerOnlyDirectory {
        return ensureOwnerOnlyDirectory(this.#directoryPath);
    }

    private readStoredMaterial(directory = this.directory()): StoredFindMyMaterial {
        const record = readOwnerOnlyFileBuffer(
            directory,
            FIND_MY_MATERIAL_FILE,
            MAX_FIND_MY_MATERIAL_RECORD_BYTES
        );
        if (record !== null) return parseStoredMaterial(record);

        return {
            LocalStorage: readOwnerOnlyFileBuffer(
                directory,
                FIND_MY_KEY_FILES.LocalStorage,
                MAX_IMPORTED_KEY_FILE_BYTES
            ),
            FMIP: readOwnerOnlyFileBuffer(
                directory,
                FIND_MY_KEY_FILES.FMIP,
                MAX_IMPORTED_KEY_FILE_BYTES
            ),
            FMF: readOwnerOnlyFileBuffer(
                directory,
                FIND_MY_KEY_FILES.FMF,
                MAX_IMPORTED_KEY_FILE_BYTES
            )
        };
    }

    /** Clears the in-memory key cache (call after a re-import). */
    clearCache(): void {
        for (const type of FIND_MY_KEY_TYPES) this.#cache[type]?.fill(0);
        this.#cache = {};
        this.#cacheGeneration++;
    }

    /** The 32-byte LocalStorage key (raw bytes), or null if unavailable/invalid. */
    loadLocalStorageKey(): Buffer | null {
        const cached = this.#cache.LocalStorage;
        if (cached) return Buffer.from(cached);

        const key = this.readStoredMaterial().LocalStorage;
        if (key === null) return null;
        if (key.length !== 32) {
            key.fill(0);
            return null;
        }

        this.#cache.LocalStorage = key;
        return Buffer.from(key);
    }

    /** A 32-byte ChaCha20 cache key (FMIP or FMF), or null if unavailable/invalid. */
    async loadCacheKey(type: "FMIP" | "FMF"): Promise<Buffer | null> {
        const cached = this.#cache[type];
        if (cached) return Buffer.from(cached);

        const admittedGeneration = this.#cacheGeneration;
        const contents = this.readStoredMaterial()[type];
        if (contents === null) return null;

        try {
            const plistData = await this.#parsePlist(contents);
            const key = extractSymmetricKey(plistData);
            if (!key) return null;
            if (this.#cacheGeneration !== admittedGeneration) {
                key.fill(0);
                return null;
            }
            const concurrentlyCached = this.#cache[type];
            if (concurrentlyCached) {
                key.fill(0);
                return Buffer.from(concurrentlyCached);
            }
            this.#cache[type] = key;
            return Buffer.from(key);
        } catch {
            return null;
        }
    }

    /** Presence/validity for all three keys (for the settings status card). */
    async getStatus(): Promise<FindMyKeysStatus> {
        const directory = this.directory();
        const material = this.readStoredMaterial(directory);
        const localStorage = material.LocalStorage;
        const status: FindMyKeysStatus = {
            LocalStorage: {
                present: localStorage !== null,
                valid: localStorage?.length === 32
            },
            FMIP: { present: material.FMIP !== null, valid: false },
            FMF: { present: material.FMF !== null, valid: false }
        };

        for (const type of ["FMIP", "FMF"] as const) {
            const contents = material[type];
            let valid = false;
            if (contents) {
                try {
                    valid = extractSymmetricKey(await this.#parsePlist(contents)) !== null;
                } catch {
                    valid = false;
                }
            }
            status[type] = { present: contents !== null, valid };
        }

        return status;
    }

    private async isValidKeyContents(type: FindMyKeyType, contents: Buffer): Promise<boolean> {
        if (type === "LocalStorage") return contents.length === 32;
        try {
            return extractSymmetricKey(await this.#parsePlist(contents)) != null;
        } catch {
            return false;
        }
    }

    /**
     * Import the three keys from a source directory (the findmy-key-extractor output). Valid source
     * bytes are merged into one owner-only record before a single atomic publication.
     */
    async importFromDir(sourceDir: string): Promise<SharedImportFindMyKeysResult> {
        const directory = this.directory();
        // A present record is authoritative. When it is absent, this reads and verifies the three
        // legacy children as one merge snapshot without migrating them during an ordinary read.
        const stored = this.readStoredMaterial(directory);

        const imports = new Map<FindMyKeyType, Buffer>();
        const result: SharedImportFindMyKeysResult = {
            LocalStorage: "missing",
            FMIP: "missing",
            FMF: "missing"
        };
        for (const type of FIND_MY_KEY_TYPES) {
            const src = path.join(sourceDir, FIND_MY_KEY_FILES[type]);
            const contents = readImportSource(src);
            if (contents === null) {
                result[type] = "missing";
                continue;
            }
            if (!(await this.isValidKeyContents(type, contents))) {
                result[type] = "invalid";
                continue;
            }
            imports.set(type, contents);
            result[type] = "imported";
        }

        if (imports.size === 0) return result;

        const replacement = { ...stored };
        for (const [type, contents] of imports) replacement[type] = contents;
        const serialized = serializeStoredMaterial(replacement);

        // The single rename publishes either the complete old group or the complete replacement.
        // Clear both before and after the ambiguous commit boundary so a thrown write can never
        // leave cached bytes from a different on-disk generation.
        this.clearCache();
        try {
            writeOwnerOnlyFileAtomic(directory, FIND_MY_MATERIAL_FILE, serialized);
        } finally {
            this.clearCache();
        }

        return result;
    }

    /** Compatibility facade for callers that intentionally use the standalone default path. */
    static clearCache(): void {
        this.#defaultInstance.clearCache();
    }

    static loadLocalStorageKey(): Buffer | null {
        return this.#defaultInstance.loadLocalStorageKey();
    }

    static loadCacheKey(type: "FMIP" | "FMF"): Promise<Buffer | null> {
        return this.#defaultInstance.loadCacheKey(type);
    }

    static getStatus(): Promise<FindMyKeysStatus> {
        return this.#defaultInstance.getStatus();
    }

    static importFromDir(sourceDir: string): Promise<SharedImportFindMyKeysResult> {
        return this.#defaultInstance.importFromDir(sourceDir);
    }
}

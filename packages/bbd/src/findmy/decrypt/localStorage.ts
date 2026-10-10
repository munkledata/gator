import fs from "node:fs";
import crypto from "node:crypto";

/**
 * Decryption for Apple Find My's encrypted `LocalStorage.db` (friend coordinates), macOS 14.0+.
 * Ported from upstream PR #810 (itself ported from findmy-key-extractor/decrypt_localstorage.py).
 *
 * This is NOT standard SQLCipher. Apple's `sqliteCodecCCCrypto` encrypts each 4096-byte SQLite page
 * independently using an AES-256 keystream-XOR construction:
 *   keystream = AES-256-CBC-ENCRYPT(key, iv, zeros[4096])
 *   plaintext = ciphertext[0:4084] XOR keystream[0:4084]
 * where iv = LE32(pgno) ‖ reserved(12 bytes from the page tail), pgno = page_index + 1.
 */

const PAGE_SIZE = 4096;
const RESERVED_OFF = 4084;
const RESERVED_LEN = 12;
const CONTENT_LEN = RESERVED_OFF; // 4084 encrypted bytes per page
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "binary");

const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;
const WAL_FRAME_SIZE = WAL_FRAME_HEADER_SIZE + PAGE_SIZE;
const INVALID_WAL_MESSAGE = "LocalStorage.db WAL is invalid";

/** Decrypt a single 4096-byte page using AES-256-CBC keystream XOR. */
const decryptPage = (key: Buffer, page: Buffer, pageIndex: number): Buffer => {
    const pgno = pageIndex + 1;
    const reserved = page.subarray(RESERVED_OFF, RESERVED_OFF + RESERVED_LEN);

    const iv = Buffer.alloc(16);
    iv.writeUInt32LE(pgno, 0);
    reserved.copy(iv, 4);

    // Generate the keystream by CBC-*encrypting* zeros (autopadding off so output stays 4096 bytes)
    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    cipher.setAutoPadding(false);
    const keystream = Buffer.concat([cipher.update(Buffer.alloc(PAGE_SIZE)), cipher.final()]);

    const decrypted = Buffer.alloc(CONTENT_LEN);
    for (let i = 0; i < CONTENT_LEN; i++) {
        // i < CONTENT_LEN < PAGE_SIZE and both buffers are PAGE_SIZE — indices are always present.
        decrypted[i] = page[i]! ^ keystream[i]!;
    }

    const result = Buffer.concat([decrypted, reserved]);

    // Page 0 fix-up: bytes 16-23 (page size / format versions) are stored in plaintext
    if (pageIndex === 0) {
        page.copy(result, 16, 16, 24);
    }

    return result;
};

/**
 * Decrypt every page of the database file buffer.
 * @throws if page 0 does not decrypt to a valid SQLite header (wrong key / corrupt db).
 */
const decryptDatabaseBuffer = (key: Buffer, data: Buffer): Buffer => {
    const numPages = Math.floor(data.length / PAGE_SIZE);
    if (numPages === 0) throw new Error("LocalStorage.db is empty");

    const pages: Buffer[] = [];
    for (let i = 0; i < numPages; i++) {
        const page = data.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE);
        pages.push(decryptPage(key, page, i));
    }

    const output = Buffer.concat(pages);
    if (!output.subarray(0, 16).equals(SQLITE_MAGIC)) {
        throw new Error("LocalStorage.db decryption failed — page 0 is not a SQLite header (wrong key?)");
    }

    return output;
};

/** Apply the committed frames of the current WAL generation, the same frames SQLite would read. */
const applyWal = (key: Buffer, walData: Buffer, dbPages: Buffer): Buffer => {
    if (walData.length < WAL_HEADER_SIZE) return dbPages;
    // SQLite ignores a file without a WAL magic number.
    const magic = walData.readUInt32BE(0);
    if (magic !== 0x377f0682 && magic !== 0x377f0683) return dbPages;

    const salt1 = walData.readUInt32BE(16);
    const salt2 = walData.readUInt32BE(20);
    const completeFrameCount = Math.floor(
        (walData.length - WAL_HEADER_SIZE) / WAL_FRAME_SIZE
    );
    // Frames from an older WAL generation are left behind after a checkpoint restarts the WAL;
    // their salts differ from the header's. Frames after the last commit frame belong to an
    // unfinished transaction. SQLite ignores both, so stop at the first old frame and keep only
    // the frames up to the last commit frame (the one whose commit field is non-zero).
    let usableFrameCount = 0;
    for (let frameIndex = 0; frameIndex < completeFrameCount; frameIndex += 1) {
        const offset = WAL_HEADER_SIZE + frameIndex * WAL_FRAME_SIZE;
        if (walData.readUInt32BE(offset + 8) !== salt1 || walData.readUInt32BE(offset + 12) !== salt2) break;
        if (walData.readUInt32BE(offset + 4) !== 0) usableFrameCount = frameIndex + 1;
    }

    const basePageCount = dbPages.length / PAGE_SIZE;
    const maximumPageNumber = basePageCount + usableFrameCount;
    let highestPageNumber = basePageCount;

    // Bound reconstruction span to the loaded database plus one page per usable frame. A sparse
    // WAL outside that policy fails closed instead of letting four header bytes amplify allocation.
    for (let frameIndex = 0; frameIndex < usableFrameCount; frameIndex += 1) {
        const offset = WAL_HEADER_SIZE + frameIndex * WAL_FRAME_SIZE;
        const pageNumber = walData.readUInt32BE(offset);
        if (pageNumber === 0 || pageNumber > maximumPageNumber) {
            throw new Error(INVALID_WAL_MESSAGE);
        }
        highestPageNumber = Math.max(highestPageNumber, pageNumber);
    }

    let output = dbPages;
    let expandedOutput: Buffer | null = null;
    try {
        if (highestPageNumber > basePageCount) {
            expandedOutput = Buffer.alloc(highestPageNumber * PAGE_SIZE);
            dbPages.copy(expandedOutput);
            dbPages.fill(0);
            output = expandedOutput;
        }

        for (let frameIndex = 0; frameIndex < usableFrameCount; frameIndex += 1) {
            const offset = WAL_HEADER_SIZE + frameIndex * WAL_FRAME_SIZE;
            // Frame header: pgno is a big-endian uint32 at offset 0
            const pageIndex = walData.readUInt32BE(offset) - 1;
            const framePage = walData.subarray(
                offset + WAL_FRAME_HEADER_SIZE,
                offset + WAL_FRAME_SIZE
            );
            const decrypted = decryptPage(key, framePage, pageIndex);
            try {
                decrypted.copy(output, pageIndex * PAGE_SIZE);
            } finally {
                decrypted.fill(0);
            }
        }
        return output;
    } catch (error) {
        expandedOutput?.fill(0);
        throw error;
    }
};

/**
 * Decrypt LocalStorage.db (+ WAL if present) into a plaintext SQLite buffer.
 *
 * @param key 32-byte LocalStorage key
 * @param dbPath Path to the encrypted LocalStorage.db
 * @param walPath Optional path to LocalStorage.db-wal (defaults to `${dbPath}-wal`)
 */
export const decryptLocalStorageDb = (key: Buffer, dbPath: string, walPath?: string): Buffer => {
    if (key.length !== 32) throw new Error(`Expected 32-byte LocalStorage key, got ${key.length}`);

    const data = fs.readFileSync(dbPath);
    let output = decryptDatabaseBuffer(key, data);

    const resolvedWalPath = walPath ?? `${dbPath}-wal`;
    try {
        if (fs.existsSync(resolvedWalPath)) {
            const walData = fs.readFileSync(resolvedWalPath);
            if (walData.length > WAL_HEADER_SIZE) {
                output = applyWal(key, walData, output);
            }
        }
    } catch (error) {
        output.fill(0);
        throw error;
    }

    return output;
};

import * as bplist from "bplist-parser";

/**
 * A safe front door for bplist-parser, used for binary plists from chat.db.
 *
 * bplist-parser (0.5.0) parses an object again every time something refers to it, remembers
 * nothing, and has no limit on loops or repeated references. So a few hundred bytes whose arrays
 * point at the same child twice cost 2^depth work, and a small array of references to one long
 * string copies it again for every reference. This file walks the plist once, remembers each
 * object's totals, and counts what the parser would do; anything over the limits is refused before
 * the parser runs.
 *
 * The walk mirrors node_modules/bplist-parser/dist/index.mjs. It is stricter than the library
 * about broken files: a loop, a reference to a missing object, nesting deeper than 256 levels, an
 * unknown object type, an integer, date or data marker Apple never writes, a trailer number that
 * needs more than 32 bits, or a dictionary key that is not a string is refused too. Callers
 * already turn any throw into "no data".
 *
 * Integers come back exactly: a number within ±2^53, otherwise a bigint. Every caller checks the
 * type of what it reads, so a bigint is skipped like any other value it cannot use.
 */

/** Most objects the parser may visit, counting repeats. Real Messages plists visit a few thousand. */
export const BPLIST_MAX_VISITS = 100_000;
/** Most bytes the parser may copy for strings and integers, counting repeats. */
export const BPLIST_MAX_COPIED_BYTES = 8 * 1024 * 1024;
/** Deepest nesting the parser may recurse into. */
const BPLIST_MAX_DEPTH = 256;
/** bplist-parser's own limit on the number of objects in one file. */
const BPLIST_MAX_OBJECTS = 32_768;

export interface BplistWork {
    /** How many objects the parser would visit, counting every repeat visit. */
    visits: number;
    /** How many string and integer bytes the parser would copy, counting every repeat. */
    copiedBytes: number;
}

/**
 * Count the work bplist-parser would do for this buffer, without doing it.
 *
 * Throws "binary plist is too costly to parse" as soon as the running totals pass a limit, so the
 * walk itself stays small too. Throws a different fixed error when the file is broken.
 */
export function countBplistWork(buffer: Buffer): BplistWork {
    if (buffer.length < 40 || buffer.toString("utf8", 0, 8) !== "bplist00") throw malformed();

    // The last 32 bytes are the trailer. The object count, top object and offset-table position
    // are 64-bit numbers, and the library reads all 64 bits. Real files need far fewer than 32, so
    // a non-zero high half is refused, and this walk always sees the same file as the library.
    const trailerStart = buffer.length - 32;
    const offsetSize = buffer[trailerStart + 6]!;
    const refSize = buffer[trailerStart + 7]!;
    for (const highHalf of [8, 16, 24]) {
        if (buffer.readUInt32BE(trailerStart + highHalf) !== 0) throw malformed();
    }
    const objectCount = buffer.readUInt32BE(trailerStart + 12);
    const topObject = buffer.readUInt32BE(trailerStart + 20);
    const tableOffset = buffer.readUInt32BE(trailerStart + 28);
    if (offsetSize < 1 || offsetSize > 4 || refSize < 1 || refSize > 4) throw malformed();
    if (
        objectCount > BPLIST_MAX_OBJECTS ||
        topObject >= objectCount ||
        tableOffset + objectCount * offsetSize > trailerStart
    ) {
        throw malformed();
    }

    /** Read a big-endian whole number of `size` bytes, which must end before the trailer. */
    const readUInt = (at: number, size: number): number => {
        if (at + size > trailerStart) throw malformed();
        let value = 0;
        for (let i = 0; i < size; i++) value = value * 256 + buffer[at + i]!;
        return value;
    };

    /** Where object `index` starts. */
    const offsetOf = (index: number): number => {
        if (index >= objectCount) throw malformed();
        const offset = readUInt(tableOffset + index * offsetSize, offsetSize);
        if (offset >= trailerStart) throw malformed();
        return offset;
    };

    /** The length of a string, data, array or dictionary, and where its contents start. */
    const lengthAndStart = (offset: number, lowNibble: number): { length: number; start: number } => {
        if (lowNibble !== 0x0f) return { length: lowNibble, start: offset + 1 };
        // A longer length follows as a small integer: 0x10, 0x11 or 0x12 means 1, 2 or 4 bytes.
        const lengthMarker = readUInt(offset + 1, 1);
        if (lengthMarker < 0x10 || lengthMarker > 0x12) throw malformed();
        const size = 2 ** (lengthMarker & 0x0f);
        return { length: readUInt(offset + 2, size), start: offset + 2 + size };
    };

    // Running totals for the whole parse. They only grow, so the walk stops the moment one of
    // them passes its limit, however the plist is shaped.
    const total: BplistWork = { visits: 0, copiedBytes: 0 };
    const add = (visits: number, copiedBytes: number): void => {
        total.visits += visits;
        total.copiedBytes += copiedBytes;
        if (total.visits > BPLIST_MAX_VISITS || total.copiedBytes > BPLIST_MAX_COPIED_BYTES) {
            throw new Error("binary plist is too costly to parse");
        }
    };

    // What one visit to each finished object costs, and how many levels of nesting sit below it.
    const finished = new Map<number, BplistWork & { levelsBelow: number }>();
    // The objects on the path from the top object down to the current one.
    const onPath = new Set<number>();

    /** Count one visit to object `index` at nesting `depth`. Returns the levels below it. */
    const walk = (index: number, depth: number): number => {
        if (onPath.has(index)) throw new Error("binary plist refers to itself");
        const known = finished.get(index);
        if (known) {
            if (depth + known.levelsBelow > BPLIST_MAX_DEPTH) throw new Error("binary plist nests too deeply");
            add(known.visits, known.copiedBytes);
            return known.levelsBelow;
        }
        if (depth > BPLIST_MAX_DEPTH) throw new Error("binary plist nests too deeply");

        const visitsBefore = total.visits;
        const copiedBytesBefore = total.copiedBytes;
        const offset = offsetOf(index);
        const type = buffer[offset]! >> 4;
        const lowNibble = buffer[offset]! & 0x0f;
        let levelsBelow = 0;
        switch (type) {
            case 0x0: // null, true, false or a fill byte
            case 0x2: // real number
            case 0x8: // UID
                add(1, 0);
                break;
            case 0x3: // date: always 0x33; for any other marker the library prints a warning per visit
                if (lowNibble !== 0x3) throw malformed();
                add(1, 0);
                break;
            case 0x4: // data: a view of the buffer, but the library reads its length on every visit
                lengthAndStart(offset, lowNibble); // refuses a length field longer than 4 bytes
                add(1, 0);
                break;
            case 0x1: // integer of 2^n bytes, read byte by byte on every visit
                // Apple writes 1, 2, 4, 8 or 16 bytes. The library builds a longer one as a bigint,
                // one byte at a time, which costs the square of its length: 250 references to one
                // 32 KiB integer took 15 s. So a longer one is refused, even once.
                if (lowNibble > 4) throw malformed();
                // A 16-byte visit is charged as 4 KiB of copying, a deliberately high price kept from
                // bplist-parser 0.3.2, which built a big-integer object per visit. One still parses.
                add(1, lowNibble === 4 ? 4096 : 2 ** lowNibble);
                break;
            case 0x5: // ASCII string: one byte per character
                add(1, lengthAndStart(offset, lowNibble).length);
                break;
            case 0x6: // UTF-16 string: two bytes per character
                add(1, 2 * lengthAndStart(offset, lowNibble).length);
                break;
            case 0xa: // array: `length` references
            case 0xd: {
                // dictionary: `length` key references, then `length` value references
                const { length, start } = lengthAndStart(offset, lowNibble);
                const references = type === 0xa ? length : 2 * length;
                if (start + references * refSize > trailerStart) throw malformed();
                add(1, 0);
                onPath.add(index);
                for (let i = 0; i < references; i++) {
                    const child = readUInt(start + i * refSize, refSize);
                    if (type === 0xd && i < length) {
                        // The library turns each key into a property name, so a data, array or
                        // dictionary key would be converted to text again on every visit. Plists
                        // only ever use string keys: ASCII (0x5) or UTF-16 (0x6).
                        const keyType = buffer[offsetOf(child)]! >> 4;
                        if (keyType !== 0x5 && keyType !== 0x6) throw malformed();
                    }
                    levelsBelow = Math.max(levelsBelow, 1 + walk(child, depth + 1));
                }
                onPath.delete(index);
                break;
            }
            default:
                throw malformed(); // bplist-parser does not know this type either
        }
        finished.set(index, {
            visits: total.visits - visitsBefore,
            copiedBytes: total.copiedBytes - copiedBytesBefore,
            levelsBelow
        });
        return levelsBelow;
    };

    walk(topObject, 0);
    return { visits: total.visits, copiedBytes: total.copiedBytes };
}

/**
 * Parse a binary plist with bplist-parser, but only after {@link countBplistWork} shows the parse
 * stays within the limits. Throws "binary plist is too costly to parse" when it would not.
 */
export function parseBoundedBplist(buffer: Buffer): unknown[] {
    countBplistWork(buffer);
    return bplist.parseBuffer<unknown>(buffer);
}

function malformed(): Error {
    return new Error("binary plist is malformed");
}

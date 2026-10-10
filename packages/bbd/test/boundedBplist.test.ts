import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { countBplistWork, parseBoundedBplist } from "../src/data/imessage/boundedBplist";
import { parseMessageSummaryMetadata } from "../src/data/imessage/messageSummaryInfo";
import { parsePayloadData } from "../src/data/imessage/payloadData";
import { extractBackgroundChannelGuid } from "../src/data/imessage/transcriptBackground";

/**
 * A tiny test-only binary-plist writer. Each object is given as its raw bytes, and references inside
 * objects are object indexes of `refSize` bytes. It adds the "bplist00" header, a 4-byte offset
 * table and the 32-byte trailer.
 */
function plist(objects: number[][], top: number, refSize = 1): Buffer {
    const header = Buffer.from("bplist00", "ascii");
    const offsets: number[] = [];
    let at = header.length;
    for (const object of objects) {
        offsets.push(at);
        at += object.length;
    }
    const table = Buffer.alloc(objects.length * 4);
    offsets.forEach((offset, index) => table.writeUInt32BE(offset, index * 4));
    const trailer = Buffer.alloc(32);
    trailer[6] = 4; // offset-table entry size
    trailer[7] = refSize;
    trailer.writeUInt32BE(objects.length, 12);
    trailer.writeUInt32BE(top, 20);
    trailer.writeUInt32BE(at, 28); // the offset table starts right after the objects
    return Buffer.concat([header, ...objects.map(object => Buffer.from(object)), table, trailer]);
}

/** A sized object's marker: counts below 15 fit in the low nibble, larger ones follow as 0x11 + 2 bytes. */
function marker(type: number, count: number): number[] {
    return count < 15 ? [(type << 4) | count] : [(type << 4) | 0x0f, 0x11, count >> 8, count & 0xff];
}

/** Object 0 is the string "x"; object k is an array that holds object k-1 twice. */
function sharedReferenceObjects(depth: number): number[][] {
    const objects: number[][] = [[0x51, 0x78]];
    for (let k = 1; k <= depth; k++) objects.push([0xa2, k - 1, k - 1]);
    return objects;
}

/** A few bytes that bplist-parser expands into 2^depth copies of "x". */
function sharedReferences(depth: number): Buffer {
    return plist(sharedReferenceObjects(depth), depth);
}

/** A message_summary_info-shaped dictionary { rp: [0], zz: <shared-reference chain> }. */
function summaryWithChain(depth: number): Buffer {
    const objects = sharedReferenceObjects(depth);
    const add = (bytes: number[]): number => objects.push(bytes) - 1;
    const rpKey = add([0x52, 0x72, 0x70]); // "rp"
    const zzKey = add([0x52, 0x7a, 0x7a]); // "zz"
    const zero = add([0x10, 0x00]);
    const retractedParts = add([0xa1, zero]);
    const root = add([0xd2, rpKey, zzKey, retractedParts, depth]);
    return plist(objects, root);
}

function elapsedMs(run: () => void): number {
    const started = performance.now();
    run();
    return performance.now() - started;
}

test("countBplistWork counts every visit and copy bplist-parser would make for shared references", () => {
    assert.deepEqual(countBplistWork(sharedReferences(10)), { visits: 2047, copiedBytes: 1024 });
});

test("parseBoundedBplist refuses an exponential shared-reference plist before parsing it", () => {
    const ms = elapsedMs(() => assert.throws(() => parseBoundedBplist(sharedReferences(40)), /too costly to parse/));
    assert.ok(ms < 100, `refusal took ${ms.toFixed(1)} ms`);
});

test("the three chat.db plist readers return null quickly for a shared-reference plist", () => {
    const blob = sharedReferences(22);
    const readers: Array<[string, (value: unknown) => unknown]> = [
        ["parsePayloadData", parsePayloadData],
        ["parseMessageSummaryMetadata", parseMessageSummaryMetadata],
        ["extractBackgroundChannelGuid", extractBackgroundChannelGuid]
    ];
    for (const [name, read] of readers) {
        let result: unknown = "not run";
        const ms = elapsedMs(() => {
            result = read(blob);
        });
        assert.equal(result, null, name);
        assert.ok(ms < 250, `${name} took ${ms.toFixed(1)} ms`);
    }
});

test("a summary that hides a costly chain is refused, while a cheap one still decodes", () => {
    assert.equal(parseMessageSummaryMetadata(summaryWithChain(18)), null);
    assert.deepEqual(parseMessageSummaryMetadata(summaryWithChain(2))?.messageSummaryInfo, { retractedParts: [0] });
});

test("many references to one long string or one wide integer are refused", () => {
    const longString = [...marker(0x5, 4000), ...Array<number>(4000).fill(0x61)];
    const references = (count: number): number[] => [...marker(0xa, count), ...Array<number>(count).fill(0)];
    // 2,500 x 4,000 bytes = 10,000,000 copied bytes, over the 8 MiB limit.
    assert.throws(() => parseBoundedBplist(plist([longString, references(2500)], 1)), /too costly to parse/);
    // 2,000 x 4,000 bytes = 8,000,000 copied bytes is still allowed.
    assert.equal((parseBoundedBplist(plist([longString, references(2000)], 1))[0] as string[]).length, 2000);

    // An integer marker with low nibble 0xF means 32,768 data bytes, read again on every reference.
    const wideInteger = [0x1f, ...Array<number>(32_768).fill(0)];
    assert.throws(() => parseBoundedBplist(plist([wideInteger, references(300)], 1)), /too costly to parse/);
});

test("malformed plists are refused: a loop, a missing object, deep nesting and an unknown type", () => {
    assert.throws(() => countBplistWork(plist([[0xa1, 0]], 0)), /refers to itself/);
    assert.throws(() => countBplistWork(plist([[0xa1, 5]], 0)), /malformed/);
    assert.throws(() => countBplistWork(plist([[0x70]], 0)), /malformed/);

    // A chain of one-element arrays, using 2-byte references so it can be longer than 256.
    const chain = (length: number): Buffer => {
        const objects: number[][] = [[0x51, 0x78]];
        for (let k = 1; k <= length; k++) objects.push([0xa1, (k - 1) >> 8, (k - 1) & 0xff]);
        return plist(objects, length, 2);
    };
    assert.deepEqual(countBplistWork(chain(256)), { visits: 257, copiedBytes: 1 });
    assert.throws(() => countBplistWork(chain(257)), /nests too deeply/);
});

test("a URL preview whose UID pointers fan out is refused quickly by parsePayloadData", () => {
    // NSKeyedArchiver objects point at each other with UID values, which bplist-parser leaves alone.
    // Here $objects[k] is an array of four UIDs that all point at $objects[k-1], twelve levels deep.
    const objects: number[][] = [];
    const add = (bytes: number[]): number => objects.push(bytes) - 1;
    const ascii = (text: string): number[] => [0x50 | text.length, ...Buffer.from(text, "ascii")];
    const topKey = add(ascii("$top"));
    const rootKey = add(ascii("root"));
    const objectsKey = add(ascii("$objects"));
    const uids: number[] = [];
    for (let k = 0; k <= 12; k++) uids.push(add([0x80, k]));
    const entries = [add(ascii("x"))];
    for (let k = 1; k <= 12; k++) entries.push(add([0xa4, uids[k - 1]!, uids[k - 1]!, uids[k - 1]!, uids[k - 1]!]));
    const objectTable = add([0xa0 | entries.length, ...entries]);
    const top = add([0xd1, rootKey, uids[12]!]);
    const archive = add([0xd2, topKey, objectsKey, top, objectTable]);
    const blob = plist(objects, archive);

    // The plist itself is cheap to parse, so only the archive walk can stop this one.
    assert.ok(countBplistWork(blob).visits < 100);
    let result: unknown = "not run";
    const ms = elapsedMs(() => {
        result = parsePayloadData(blob);
    });
    assert.equal(result, null);
    assert.ok(ms < 250, `parsePayloadData took ${ms.toFixed(1)} ms`);
});

test("the chat.db plist readers no longer call bplist-parser directly", () => {
    for (const file of ["payloadData.ts", "messageSummaryInfo.ts", "transcriptBackground.ts"]) {
        const source = fs.readFileSync(path.resolve(import.meta.dirname, "../src/data/imessage", file), "utf8");
        assert.equal(source.includes("bplist.parseBuffer"), false, file);
    }
});

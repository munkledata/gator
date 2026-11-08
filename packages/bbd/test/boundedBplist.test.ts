import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

/** An array object holding `count` references to object `child`. */
function arrayOf(count: number, child: number): number[] {
    return [...marker(0xa, count), ...Array<number>(count).fill(child)];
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

/** Each of the three chat.db plist readers returns null for `blob`, well within 250 ms. */
function assertReadersReturnNullQuickly(blob: Buffer): void {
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
}

test("countBplistWork counts every visit and copy bplist-parser would make for shared references", () => {
    assert.deepEqual(countBplistWork(sharedReferences(10)), { visits: 2047, copiedBytes: 1024 });
});

test("parseBoundedBplist refuses an exponential shared-reference plist before parsing it", () => {
    const ms = elapsedMs(() => assert.throws(() => parseBoundedBplist(sharedReferences(40)), /too costly to parse/));
    assert.ok(ms < 100, `refusal took ${ms.toFixed(1)} ms`);
});

test("the three chat.db plist readers return null quickly for a shared-reference plist", () => {
    assertReadersReturnNullQuickly(sharedReferences(22));
});

test("a summary that hides a costly chain is refused, while a cheap one still decodes", () => {
    assert.equal(parseMessageSummaryMetadata(summaryWithChain(18)), null);
    assert.deepEqual(parseMessageSummaryMetadata(summaryWithChain(2))?.messageSummaryInfo, { retractedParts: [0] });
});

test("many references to one long string are refused", () => {
    const longString = [...marker(0x5, 4000), ...Array<number>(4000).fill(0x61)];
    // 2,500 x 4,000 bytes = 10,000,000 copied bytes, over the 8 MiB limit.
    assert.throws(() => parseBoundedBplist(plist([longString, arrayOf(2500, 0)], 1)), /too costly to parse/);
    // 2,000 x 4,000 bytes = 8,000,000 copied bytes is still allowed.
    assert.equal((parseBoundedBplist(plist([longString, arrayOf(2000, 0)], 1))[0] as string[]).length, 2000);
});

test("an integer longer than 16 bytes is refused, even once", () => {
    // An integer marker with low nibble 0xF means 32,768 data bytes. Apple never writes an integer
    // longer than 16 bytes, and bplist-parser builds one as a bigint a byte at a time, which costs
    // the square of its length. 250 references stay under the copied-bytes limit (8,192,000 bytes),
    // yet would take the parser seconds.
    const wideInteger = [0x1f, ...Array<number>(32_768).fill(0)];
    assert.throws(() => countBplistWork(plist([wideInteger], 0)), /malformed/);
    const blob = plist([wideInteger, arrayOf(250, 0)], 1);
    assert.throws(() => countBplistWork(blob), /malformed/);
    assertReadersReturnNullQuickly(blob);
});

test("a data object whose length field is longer than 4 bytes is refused", () => {
    // 0x4F 0x1F starts a data object with a 32,768-byte length field, which bplist-parser reads byte
    // by byte on every visit. Three nested arrays of 46 references visit it 97,336 times, under the
    // visit limit; that used to take seconds.
    const data = [0x4f, 0x1f, ...Array<number>(32_768).fill(0)];
    const blob = plist([data, arrayOf(46, 0), arrayOf(46, 1), arrayOf(46, 2)], 3);
    assert.throws(() => countBplistWork(blob), /malformed/);
    assertReadersReturnNullQuickly(blob);
});

test("a date whose marker is not 0x33 is refused, so bplist-parser never prints a warning per visit", t => {
    // bplist-parser prints "Unknown date type" for every visit to such a date: 97,336 lines here.
    const date = [0x30, ...Array<number>(8).fill(0)];
    const blob = plist([date, arrayOf(46, 0), arrayOf(46, 1), arrayOf(46, 2)], 3);
    assert.throws(() => countBplistWork(blob), /malformed/);
    const printed = t.mock.method(console, "error", () => {});
    assertReadersReturnNullQuickly(blob);
    assert.equal(printed.mock.callCount(), 0);
});

test("many references to one 16-byte integer are refused, while a single one still parses", () => {
    // Each visit to a 16-byte integer is charged as 4 KiB of copying, a deliberately high price
    // (bplist-parser 0.3.2 built a big-integer object per visit, which took about 0.4 s here).
    // Three nested arrays of 46 references visit it 97,336 times, under the visit limit.
    const wideInteger = [0x14, ...Array<number>(16).fill(0x7f)];
    const blob = plist([wideInteger, arrayOf(46, 0), arrayOf(46, 1), arrayOf(46, 2)], 3);
    assert.throws(() => countBplistWork(blob), /too costly to parse/);
    assertReadersReturnNullQuickly(blob);

    const [single] = parseBoundedBplist(plist([wideInteger, arrayOf(3, 0)], 1)) as [unknown[]];
    assert.deepEqual(single, Array(3).fill(BigInt(`0x${"7f".repeat(16)}`)));
});

test("the walk reads the whole 64-bit trailer and needs the exact bplist00 header, as the parser does", () => {
    const valid = plist([[0x51, 0x78]], 0);
    assert.deepEqual(countBplistWork(valid), { visits: 1, copiedBytes: 1 });
    // A non-zero high half in the object count, the top object or the offset-table position: the
    // parser reads all 64 bits, so the walk must not look at the low 32 bits alone.
    for (const field of [8, 16, 24]) {
        const blob = Buffer.from(valid);
        blob[blob.length - 32 + field] = 1;
        assert.throws(() => countBplistWork(blob), /malformed/, `trailer field at byte ${field}`);
    }
    const otherVersion = Buffer.from(valid);
    otherVersion.write("bplist15", 0, "latin1");
    assert.throws(() => countBplistWork(otherVersion), /malformed/);
});

/** One binary plist made by plutil from a <dict> body. */
function plutilDict(body: string): Buffer {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body}</dict></plist>`;
    return execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], { input: xml });
}

test("4- and 8-byte integers read exactly, and one beyond 2^53 comes back as a bigint", () => {
    const blob = plutilDict(
        `<key>ms</key><integer>1700000000000</integer>` +
            `<key>u32max</key><integer>4294967295</integer>` +
            `<key>over31</key><integer>2147483648</integer>` +
            `<key>past53</key><integer>9007199254740993</integer>` +
            `<key>negative</key><integer>-5</integer>`
    );
    const [root] = parseBoundedBplist(blob) as [Record<string, unknown>];
    assert.equal(root["ms"], 1_700_000_000_000); // bplist-parser 0.3.2 read -807,049,216
    assert.equal(root["u32max"], 4_294_967_295); // 0.3.2: -1
    assert.equal(root["over31"], 2_147_483_648); // 0.3.2: -2,147,483,648
    assert.equal(root["past53"], 9_007_199_254_740_993n); // 0.3.2: 1
    assert.equal(root["negative"], -5);
});

test("the chat.db readers treat a bigint like any other number they cannot use", () => {
    // A retracted part index beyond 2^53 is skipped (and marks the summary incomplete); the
    // usable index next to it still decodes, and nothing throws. bplist-parser 0.3.2 read
    // 2^53 + 2 as 2, so it reported a part as retracted that never was.
    const blob = plutilDict(`<key>rp</key><array><integer>9007199254740994</integer><integer>1</integer></array>`);
    assert.deepEqual(parseMessageSummaryMetadata(blob)?.messageSummaryInfo, { retractedParts: [1] });
});

test("a dictionary key that is not a string is refused before bplist-parser turns it into text", () => {
    // Object 0 is 16,383 bytes of data; object 1 is a dictionary of 49,999 entries whose keys and
    // values are all object 0. bplist-parser would decode the data to text for every key: seconds.
    const data = [...marker(0x4, 16_383), ...Array<number>(16_383).fill(0x61)];
    const dictionary = [...marker(0xd, 49_999), ...Array<number>(2 * 49_999).fill(0)];
    const blob = plist([data, dictionary], 1);
    assert.throws(() => countBplistWork(blob), /malformed/);
    assertReadersReturnNullQuickly(blob);

    // An array or integer key is refused too; a string key is fine.
    const keyedBy = (key: number[]): Buffer => plist([key, [0xd1, 0, 0]], 1);
    assert.throws(() => countBplistWork(keyedBy([0xa0])), /malformed/);
    assert.throws(() => countBplistWork(keyedBy([0x10, 0x01])), /malformed/);
    assert.deepEqual(countBplistWork(keyedBy([0x51, 0x6b])), { visits: 3, copiedBytes: 2 });
});

test("real Apple plists with dates, data and non-ASCII keys still parse", () => {
    const xml =
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>` +
        `<key>when</key><date>2026-10-10T12:00:00Z</date>` +
        `<key>small</key><data>AAEC</data>` +
        `<key>large</key><data>${Buffer.alloc(300, 7).toString("base64")}</data>` +
        `<key>café</key><string>déjà vu</string>` +
        `</dict></plist>`;
    const blob = execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], { input: xml });
    const [root] = parseBoundedBplist(blob) as [Record<string, unknown>];
    assert.equal((root["when"] as Date).toISOString(), "2026-10-10T12:00:00.000Z");
    assert.deepEqual(root["small"], Buffer.from([0, 1, 2]));
    assert.deepEqual(root["large"], Buffer.alloc(300, 7));
    assert.equal(root["café"], "déjà vu");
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

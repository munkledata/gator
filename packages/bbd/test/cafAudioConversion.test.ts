import { after, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { mountAttachmentRoutes, VOICE_MESSAGE_CONVERSION_ERROR } from "../src/api/attachmentRoutes";
import {
    CafAudioConverter,
    isConversionFailure,
    type AfconvertExecutionOptions,
    type AfconvertRunner,
    type ConversionFailure,
    type ConvertedAudio
} from "../src/data/imessage/cafAudioConversion";
import { convertedCafTransferName, isCafAudio } from "../src/data/imessage/cafAudio";
import { serializeAttachment } from "../src/serialize/attachmentSerializer";
import { serializeMessage } from "../src/serialize/messageSerializer";
import { ConversationExporter } from "../src/message-backup/ConversationExporter";
import { emptyManifest } from "../src/message-backup/manifest";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const PASSWORD_HEADERS = { authorization: "Bearer pw" };
const M4A_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x1c]),
    Buffer.from("ftypM4A \0\0\0\0M4A mp42isom", "latin1"),
    Buffer.from("CONVERTED-AAC-AUDIO")
]);
const CAF_BYTES = Buffer.from("caff\0\x01\0\0ORIGINAL-OPUS-VOICE-MEMO", "latin1");
const roots: string[] = [];

after(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tmpRoot(): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-caf-")));
    roots.push(root);
    return root;
}

interface AfconvertCall {
    args: readonly string[];
    options: AfconvertExecutionOptions;
    /** The bytes afconvert was given to read. */
    input: Buffer;
}

/** A test double for afconvert that records its calls and writes `output` to the output path. */
function fakeAfconvert(output: Buffer | Error = M4A_BYTES): { runner: AfconvertRunner; calls: AfconvertCall[] } {
    const calls: AfconvertCall[] = [];
    const runner: AfconvertRunner = async (args, options) => {
        calls.push({ args: [...args], options, input: fs.readFileSync(options.inputPath) });
        if (output instanceof Error) throw output;
        fs.writeFileSync(args[args.length - 1]!, output);
    };
    return { runner, calls };
}

function converted(result: ConvertedAudio | ConversionFailure | null): ConvertedAudio {
    assert.ok(
        result !== null && !isConversionFailure(result),
        `expected a converted file, got ${JSON.stringify(result)}`
    );
    return result;
}

function readConverted(result: ConvertedAudio | ConversionFailure | null): Buffer {
    const file = converted(result);
    try {
        const bytes = Buffer.alloc(file.size);
        fs.readSync(file.fd, bytes, 0, bytes.length, 0);
        return bytes;
    } finally {
        fs.closeSync(file.fd);
    }
}

async function convertFile(
    converter: CafAudioConverter,
    guid: string,
    filePath: string
): Promise<ConvertedAudio | ConversionFailure> {
    const fd = fs.openSync(filePath, "r");
    try {
        return await converter.convert(guid, { fd });
    } finally {
        fs.closeSync(fd);
    }
}

function cacheEntries(cacheDirectory: string): string[] {
    return fs.existsSync(cacheDirectory) ? fs.readdirSync(cacheDirectory).sort() : [];
}

function seedVoiceMemo(root: string, transferName = "Audio Message.caf", body: Buffer = CAF_BYTES) {
    const file = path.join(root, "Attachments", "ab", "01", "GUID", transferName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
}

/** A chat.db attachment table with the uti column, like a real one. */
function attachmentDb(
    rows: Array<[guid: string, file: string, mime: string | null, name: string | null, uti: string | null]>
) {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, uti TEXT)"
    );
    const insert = db.prepare(
        "INSERT INTO attachment(guid, filename, mime_type, transfer_name, uti) VALUES (?,?,?,?,?)"
    );
    for (const row of rows) insert.run(...row);
    return db;
}

test("isCafAudio recognizes a voice message by uti, mime or name, and nothing else", () => {
    assert.equal(isCafAudio({ uti: "com.apple.coreaudio-format", mimeType: null, transferName: null }), true);
    assert.equal(isCafAudio({ mimeType: "audio/x-caf" }), true);
    assert.equal(isCafAudio({ transferName: "Audio Message.CAF" }), true);

    for (const other of [
        { uti: "public.mpeg-4-audio", mimeType: "audio/mp4", transferName: "Audio Message.m4a" },
        { uti: "public.mp3", mimeType: "audio/mpeg", transferName: "song.mp3" },
        { uti: "org.3gpp.adaptive-multi-rate-audio", mimeType: "audio/amr", transferName: "memo.amr" },
        { mimeType: "audio/aac", transferName: "x.aac" },
        { transferName: ".caf" },
        {}
    ]) {
        assert.equal(isCafAudio(other), false, JSON.stringify(other));
    }

    assert.equal(convertedCafTransferName("Audio Message.caf"), "Audio Message.m4a");
    assert.equal(convertedCafTransferName("Memo.CAF"), "Memo.m4a");
    assert.equal(convertedCafTransferName("voice"), "voice.m4a");
    assert.equal(convertedCafTransferName(null), null);
});

test("the converter runs afconvert with an argument array on a private copy, then caches", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const cacheDirectory = path.join(root, "cache", "voice-audio");
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, cacheDirectory, { afconvert: runner, timeoutMs: 1234 });

    assert.deepEqual(readConverted(await convertFile(converter, "guid-1", input)), M4A_BYTES);

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.ok(Array.isArray(call.args), "afconvert receives an argument array (execFile, no shell)");
    assert.equal(call.args.length, 6);
    assert.deepEqual(call.args.slice(0, 4), ["-f", "m4af", "-d", "aac"]);
    const [inputCopy, outputPath] = [call.args[4]!, call.args[5]!];
    assert.equal(inputCopy, call.options.inputPath);
    assert.equal(path.dirname(inputCopy), call.options.outputDirectory, "afconvert reads a private copy");
    assert.equal(path.dirname(outputPath), call.options.outputDirectory);
    assert.equal(path.dirname(call.options.outputDirectory), cacheDirectory, "afconvert writes only its temp folder");
    assert.deepEqual(call.input, CAF_BYTES);
    assert.equal(call.options.timeoutMs, 1234);
    assert.ok(call.options.maxBuffer > 0);

    // The temp folder is gone; one owner-only cache entry remains.
    const entries = cacheEntries(cacheDirectory);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /^[0-9a-f]{40}\.m4a$/);
    assert.equal(fs.statSync(path.join(cacheDirectory, entries[0]!)).mode & 0o777, 0o600);

    // Cache hit: no second afconvert run, same bytes.
    assert.deepEqual(readConverted(await convertFile(converter, "guid-1", input)), M4A_BYTES);
    assert.equal(calls.length, 1, "the cache hit does not run afconvert");

    // A changed source file (new size/mtime) is a different cache key and converts again.
    fs.writeFileSync(input, Buffer.concat([CAF_BYTES, Buffer.from("MORE")]));
    fs.closeSync(converted(await convertFile(converter, "guid-1", input)).fd);
    assert.equal(calls.length, 2);
});

test("afconvert converts the bytes of the opened descriptor even if the stored file is replaced", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner });
    const fd = fs.openSync(input, "r");
    try {
        // Replace the name with different bytes after the descriptor (and so the key) was taken.
        const replacement = `${input}.new`;
        fs.writeFileSync(replacement, Buffer.from("caff-SOMETHING-ELSE-ENTIRELY"));
        fs.renameSync(replacement, input);
        const result = await converter.convert("guid", { fd });
        fs.closeSync(converted(result).fd);
    } finally {
        fs.closeSync(fd);
    }
    assert.deepEqual(calls[0]!.input, CAF_BYTES, "the converted bytes match the cache key's file");
});

test("afconvert's own rejection is 'unconvertible', caches nothing, leaves no temp folder", async () => {
    const cases: Array<[string, Buffer | Error]> = [
        ["non-zero exit", Object.assign(new Error("Command failed"), { code: 1, killed: false, signal: null })],
        ["not an MPEG-4 file", Buffer.from("caff-not-converted")],
        ["empty output", Buffer.alloc(0)]
    ];
    for (const [label, output] of cases) {
        const root = tmpRoot();
        const input = seedVoiceMemo(root);
        const cacheDirectory = path.join(root, "cache");
        const { runner, calls } = fakeAfconvert(output);
        const converter = new CafAudioConverter(silent, cacheDirectory, { afconvert: runner });
        assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" }, label);
        assert.equal(calls.length, 1, label);
        assert.deepEqual(cacheEntries(cacheDirectory), [], `${label}: nothing cached, temp folder removed`);
        assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" }, label);
        assert.equal(calls.length, 1, `${label}: a rejection is remembered`);
    }
});

test("a timeout, sandbox, disk or changed-source failure is 'transient' and not remembered", async () => {
    const cases: Array<[string, Error]> = [
        ["timeout", Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL", code: null })],
        ["sandbox", Object.assign(new Error("image tool sandbox could not start"), { code: "ESANDBOX" })],
        ["disk full", Object.assign(new Error("no space"), { code: "ENOSPC" })],
        ["source changed", Object.assign(new Error("voice message changed while it was copied"), { code: "EIO" })]
    ];
    for (const [label, error] of cases) {
        const root = tmpRoot();
        const input = seedVoiceMemo(root);
        const cacheDirectory = path.join(root, "cache");
        const { runner, calls } = fakeAfconvert(error);
        const converter = new CafAudioConverter(silent, cacheDirectory, { afconvert: runner });
        assert.deepEqual(await convertFile(converter, "guid", input), { failure: "transient" }, label);
        assert.deepEqual(await convertFile(converter, "guid", input), { failure: "transient" }, label);
        assert.equal(calls.length, 2, `${label}: the next request tries again`);
        assert.deepEqual(cacheEntries(cacheDirectory), [], label);
    }
});

test("a source that changes while it is copied is 'transient'", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner });
    const fd = fs.openSync(input, "r");
    try {
        const pending = converter.convert("guid", { fd });
        // Grow the same inode before the copy's re-stat: size and mtime no longer match the key.
        fs.appendFileSync(input, "LATER");
        assert.deepEqual(await pending, { failure: "transient" });
    } finally {
        fs.closeSync(fd);
    }
    assert.equal(calls.length, 0, "afconvert never sees bytes that differ from the cache key");
});

test("failure memos are capped, dropping the oldest first", async () => {
    const root = tmpRoot();
    const { runner, calls } = fakeAfconvert(Object.assign(new Error("Command failed"), { code: 1 }));
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), {
        afconvert: runner,
        maxFailureMemos: 2
    });
    const files = ["a", "b", "c"].map(name => seedVoiceMemo(root, `${name}.caf`));
    for (const [index, file] of files.entries()) await convertFile(converter, `guid-${index}`, file);
    assert.equal(calls.length, 3);
    await convertFile(converter, "guid-2", files[2]!);
    assert.equal(calls.length, 3, "the newest memo is kept");
    await convertFile(converter, "guid-0", files[0]!);
    assert.equal(calls.length, 4, "the oldest memo was dropped, so that file is tried again");
});

test("a failed conversion is remembered for a short time, then retried", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    let clock = 1_700_000_000_000;
    const { runner, calls } = fakeAfconvert(Object.assign(new Error("Command failed"), { code: 1 }));
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), {
        afconvert: runner,
        failureMemoMs: 60_000,
        now: () => clock
    });
    assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" });
    clock += 59_000;
    assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" });
    assert.equal(calls.length, 1, "within the memo time afconvert does not run again");
    clock += 2_000;
    assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" });
    assert.equal(calls.length, 2, "after the memo time it is retried");
});

test("an oversized source is 'unconvertible' without running afconvert", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), {
        afconvert: runner,
        maxSourceBytes: CAF_BYTES.length - 1
    });
    assert.deepEqual(await convertFile(converter, "guid", input), { failure: "unconvertible" });
    assert.equal(calls.length, 0);
});

test("concurrent requests for one voice message share a single conversion", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const runner: AfconvertRunner = async args => {
        runs++;
        await gate;
        fs.writeFileSync(args[args.length - 1]!, M4A_BYTES);
    };
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner, maxConcurrent: 4 });
    const pending = [0, 1, 2].map(() => convertFile(converter, "guid", input));
    await new Promise(resolve => setImmediate(resolve));
    release();
    for (const result of await Promise.all(pending)) assert.deepEqual(readConverted(result), M4A_BYTES);
    assert.equal(runs, 1);
});

test("too many waiting conversions are answered 'busy'", async () => {
    const root = tmpRoot();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const runner: AfconvertRunner = async args => {
        await gate;
        fs.writeFileSync(args[args.length - 1]!, M4A_BYTES);
    };
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), {
        afconvert: runner,
        maxConcurrent: 1,
        maxQueued: 0
    });
    const first = convertFile(converter, "a", seedVoiceMemo(root, "a.caf"));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await convertFile(converter, "b", seedVoiceMemo(root, "b.caf")), { failure: "busy" });
    release();
    fs.closeSync(converted(await first).fd);
});

test("the cache evicts least recently used entries beyond its entry bound", async () => {
    const root = tmpRoot();
    const cacheDirectory = path.join(root, "cache");
    let clock = 1_700_000_000_000;
    const { runner } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, cacheDirectory, {
        afconvert: runner,
        maxCacheEntries: 2,
        now: () => clock
    });
    const names: string[] = [];
    for (const guid of ["a", "b", "c"]) {
        clock += 60_000;
        fs.closeSync(converted(await convertFile(converter, guid, seedVoiceMemo(root, `${guid}.caf`))).fd);
        // Each served entry's last-used time is the converter's clock, which orders eviction.
        names.push(...cacheEntries(cacheDirectory).filter(name => !names.includes(name)));
    }
    const remaining = cacheEntries(cacheDirectory);
    assert.equal(remaining.length, 2);
    assert.equal(remaining.includes(names[0]!), false, "the oldest entry was evicted");
    assert.ok(remaining.includes(names[2]!), "the newest entry stays");
});

test("the cache evicts least recently used entries beyond its byte bound", async () => {
    const root = tmpRoot();
    const cacheDirectory = path.join(root, "cache");
    let clock = 1_700_000_000_000;
    const { runner } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, cacheDirectory, {
        afconvert: runner,
        maxCacheBytes: M4A_BYTES.length * 2,
        now: () => clock
    });
    const names: string[] = [];
    for (const guid of ["a", "b", "c"]) {
        clock += 60_000;
        fs.closeSync(converted(await convertFile(converter, guid, seedVoiceMemo(root, `${guid}.caf`))).fd);
        names.push(...cacheEntries(cacheDirectory).filter(name => !names.includes(name)));
    }
    const remaining = cacheEntries(cacheDirectory);
    assert.equal(remaining.length, 2, "two entries fit the byte bound");
    assert.equal(remaining.includes(names[0]!), false, "the least recently used entry was evicted");
    assert.ok(remaining.includes(names[2]!));
});

test("the cache is pruned by age at first use and periodically, without a new conversion", async () => {
    const root = tmpRoot();
    const cacheDirectory = path.join(root, "cache");
    fs.mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
    let clock = Date.now();
    const old = path.join(cacheDirectory, `${"a".repeat(40)}.m4a`);
    fs.writeFileSync(old, M4A_BYTES, { mode: 0o600 });
    const staleTemp = path.join(cacheDirectory, ".tmp-stale");
    fs.mkdirSync(staleTemp);
    const longAgo = new Date(clock - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old, longAgo, longAgo);
    fs.utimesSync(staleTemp, longAgo, longAgo);

    const input = seedVoiceMemo(root);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, cacheDirectory, {
        afconvert: runner,
        maxCacheAgeMs: 30 * 24 * 60 * 60 * 1000,
        pruneIntervalMs: 60 * 60 * 1000,
        now: () => clock
    });
    const fd = fs.openSync(input, "r");
    try {
        assert.equal(converter.cached("guid", { fd }), null, "a cache-only lookup converts nothing");
    } finally {
        fs.closeSync(fd);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(cacheEntries(cacheDirectory), [], "first use pruned the expired entry and stale temp folder");

    // A later entry that expires is pruned once the interval passes, again without converting.
    const later = path.join(cacheDirectory, `${"b".repeat(40)}.m4a`);
    fs.writeFileSync(later, M4A_BYTES, { mode: 0o600 });
    clock += 31 * 24 * 60 * 60 * 1000;
    const fd2 = fs.openSync(input, "r");
    try {
        converter.cached("guid", { fd: fd2 });
    } finally {
        fs.closeSync(fd2);
    }
    assert.deepEqual(cacheEntries(cacheDirectory), []);
    assert.equal(calls.length, 0);
});

test("the download route serves a voice message as converted audio/mp4 .m4a, with Range", async () => {
    const root = tmpRoot();
    const file = seedVoiceMemo(root);
    const db = attachmentDb([["voice", file, null, "Audio Message.caf", "com.apple.coreaudio-format"]]);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner });
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, path.join(root, "Attachments")),
        audioConverter: converter,
        auth: { password: "pw" }
    });
    try {
        // HEAD before any conversion: the .m4a type, no length, and afconvert does not run.
        const head = await app.inject({
            method: "HEAD",
            url: "/api/v1/attachment/voice/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(head.statusCode, 200);
        assert.match(head.headers["content-type"] as string, /^audio\/mp4/);
        assert.equal(calls.length, 0, "HEAD does not start a conversion");

        const ok = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(ok.statusCode, 200);
        assert.deepEqual(ok.rawPayload, M4A_BYTES);
        assert.match(ok.headers["content-type"] as string, /^audio\/mp4/);
        assert.equal(
            ok.headers["content-disposition"],
            `inline; filename="${encodeURIComponent("Audio Message.m4a")}"`
        );
        assert.equal(ok.headers["content-length"], String(M4A_BYTES.length));
        assert.equal(ok.headers["accept-ranges"], "bytes");

        const ranged = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/download",
            headers: { ...PASSWORD_HEADERS, range: "bytes=4-11" }
        });
        assert.equal(ranged.statusCode, 206);
        assert.deepEqual(ranged.rawPayload, M4A_BYTES.subarray(4, 12));
        assert.equal(ranged.headers["content-range"], `bytes 4-11/${M4A_BYTES.length}`);

        const headCached = await app.inject({
            method: "HEAD",
            url: "/api/v1/attachment/voice/download",
            headers: PASSWORD_HEADERS
        });
        assert.match(headCached.headers["content-type"] as string, /^audio\/mp4/);
        assert.equal(calls.length, 1, "later requests are cache hits");

        const metadata = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/metadata",
            headers: PASSWORD_HEADERS
        });
        assert.deepEqual(metadata.json().data, {
            mimeType: "audio/mp4",
            transferName: "Audio Message.m4a",
            size: M4A_BYTES.length,
            width: null,
            height: null
        });
        const storedMetadata = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/metadata?original=true",
            headers: PASSWORD_HEADERS
        });
        assert.equal(storedMetadata.json().data.transferName, "Audio Message.caf");
        assert.equal(storedMetadata.json().data.size, CAF_BYTES.length);
    } finally {
        await app.close();
        db.close();
    }
});

test("?original=true returns the stored CAF without converting", async () => {
    const root = tmpRoot();
    const file = seedVoiceMemo(root);
    const db = attachmentDb([["voice", file, null, "Audio Message.caf", "com.apple.coreaudio-format"]]);
    const { runner, calls } = fakeAfconvert();
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, path.join(root, "Attachments")),
        audioConverter: new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner }),
        auth: { password: "pw" }
    });
    try {
        for (const flag of ["true", "1"]) {
            const original = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/voice/download?original=${flag}`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(original.statusCode, 200);
            assert.deepEqual(original.rawPayload, CAF_BYTES);
        }
        assert.equal(calls.length, 0);
    } finally {
        await app.close();
        db.close();
    }
});

test("the download route converts only CAF, and a failed conversion is a typed error, never the CAF", async () => {
    const root = tmpRoot();
    const voice = seedVoiceMemo(root);
    const busyVoice = seedVoiceMemo(root, "Busy.caf");
    const m4a = seedVoiceMemo(root, "Recording.m4a", M4A_BYTES);
    const mp3Bytes = Buffer.concat([Buffer.from("ID3"), Buffer.from("MP3-AUDIO")]);
    const mp3 = seedVoiceMemo(root, "song.mp3", mp3Bytes);
    const db = attachmentDb([
        // uti alone marks it: a voice message whose name lost its extension is still converted.
        ["voice", voice, null, "Audio Message", "com.apple.coreaudio-format"],
        ["busy", busyVoice, null, "Busy.caf", null],
        ["transient", busyVoice, null, "Transient.caf", null],
        ["m4a", m4a, "audio/mp4", "Recording.m4a", "public.mpeg-4-audio"],
        ["mp3", mp3, "audio/mpeg", "song.mp3", "public.mp3"]
    ]);

    const seen: string[] = [];
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, path.join(root, "Attachments")),
        audioConverter: {
            convert: async guid => {
                seen.push(guid);
                return { failure: guid === "busy" ? "busy" : guid === "transient" ? "transient" : "unconvertible" };
            },
            cached: () => null
        },
        auth: { password: "pw" }
    });
    try {
        for (const [guid, bytes] of [
            ["m4a", M4A_BYTES],
            ["mp3", mp3Bytes]
        ] as const) {
            const response = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/${guid}/download`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 200);
            assert.deepEqual(response.rawPayload, bytes);
        }
        assert.deepEqual(seen, [], "other audio is never converted");

        const failed = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(failed.statusCode, 500);
        assert.match(failed.headers["content-type"] as string, /application\/json/);
        assert.deepEqual(failed.json().error.type, VOICE_MESSAGE_CONVERSION_ERROR);
        assert.equal(failed.json().error.retryable, false);
        assert.equal(failed.rawPayload.includes(CAF_BYTES), false, "the CAF is never sent under the .m4a label");

        const busy = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/busy/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(busy.statusCode, 503);
        assert.equal(busy.json().error.type, VOICE_MESSAGE_CONVERSION_ERROR);
        assert.equal(busy.json().error.retryable, true);
        const transient = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/transient/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(transient.statusCode, 503);
        assert.equal(transient.json().error.retryable, true);
        assert.deepEqual(seen, ["voice", "busy", "transient"]);
    } finally {
        await app.close();
        db.close();
    }
});

test("the attachment list describes a voice message as audio/mp4 .m4a and leaves other files alone", () => {
    const voice = serializeAttachment({
        guid: "voice",
        uti: "com.apple.coreaudio-format",
        mime_type: null,
        transfer_name: "Audio Message.caf",
        total_bytes: 203002
    });
    assert.equal(voice.mimeType, "audio/mp4");
    assert.equal(voice.transferName, "Audio Message.m4a");
    assert.equal(voice.uti, "com.apple.coreaudio-format", "uti still names the stored format");
    assert.equal(voice.totalBytes, 203002);

    const served = serializeMessage(
        { guid: "m", ROWID: 1 },
        { attachments: [{ guid: "voice", uti: "com.apple.coreaudio-format", transfer_name: "Audio Message.caf" }] }
    );
    assert.equal(served.attachments?.[0]?.transferName, "Audio Message.m4a");
    assert.equal(served.attachments?.[0]?.mimeType, "audio/mp4");

    const recording = serializeAttachment({
        guid: "rec",
        uti: "public.mpeg-4-audio",
        mime_type: "audio/x-m4a",
        transfer_name: "Recording.m4a"
    });
    assert.equal(recording.mimeType, "audio/x-m4a");
    assert.equal(recording.transferName, "Recording.m4a");
});

test("the conversation backup keeps describing a voice message as the stored CAF it copies", async () => {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT,
            total_bytes INTEGER, uti TEXT, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO handle(id, country, service) VALUES ('+1111', 'us', 'iMessage');
        INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES ('iMessage;-;+1111', '+1111', 'Alice', 45);
        INSERT INTO message(guid, text, date) VALUES ('m-voice', NULL, 1000);
        INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, 1);
        INSERT INTO chat_handle_join(chat_id, handle_id) VALUES (1, 1);
        INSERT INTO attachment(guid, mime_type, transfer_name, total_bytes, uti)
            VALUES ('voice', NULL, 'Audio Message.caf', 203002, 'com.apple.coreaudio-format');
        INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1, 1);
    `);
    const root = tmpRoot();
    try {
        await new ConversationExporter(db).exportChanged(root, emptyManifest(), { nowMs: 1 });
        const directory = path.join(root, "conversations");
        const [file] = fs.readdirSync(directory);
        const exported = JSON.parse(fs.readFileSync(path.join(directory, file!), "utf8"));
        const attachment = exported.messages[0].attachments[0];
        assert.equal(attachment.transferName, "Audio Message.caf");
        assert.equal(attachment.mimeType, null);
    } finally {
        db.close();
    }
});

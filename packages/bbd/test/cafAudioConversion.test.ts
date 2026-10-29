import { after, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { mountAttachmentRoutes } from "../src/api/attachmentRoutes";
import {
    CafAudioConverter,
    type AfconvertExecutionOptions,
    type AfconvertRunner,
    type ConvertedAudio
} from "../src/data/imessage/cafAudioConversion";
import { convertedCafTransferName, isCafAudio } from "../src/data/imessage/cafAudio";
import { serializeAttachment } from "../src/serialize/attachmentSerializer";
import { serializeMessage } from "../src/serialize/messageSerializer";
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
}

/** A test double for afconvert that records its calls and writes `output` to the output path. */
function fakeAfconvert(output: Buffer | Error = M4A_BYTES): { runner: AfconvertRunner; calls: AfconvertCall[] } {
    const calls: AfconvertCall[] = [];
    const runner: AfconvertRunner = async (args, options) => {
        calls.push({ args: [...args], options });
        if (output instanceof Error) throw output;
        fs.writeFileSync(args[args.length - 1]!, output);
    };
    return { runner, calls };
}

function readConverted(converted: ConvertedAudio): Buffer {
    try {
        const bytes = Buffer.alloc(converted.size);
        fs.readSync(converted.fd, bytes, 0, bytes.length, 0);
        return bytes;
    } finally {
        fs.closeSync(converted.fd);
    }
}

function openSource(filePath: string): { path: string; fd: number } {
    return { path: filePath, fd: fs.openSync(filePath, "r") };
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

test("isCafAudio recognizes a voice message by uti, mime or extension, and nothing else", () => {
    assert.equal(isCafAudio({ uti: "com.apple.coreaudio-format", mimeType: null, transferName: null }), true);
    assert.equal(isCafAudio({ mimeType: "audio/x-caf" }), true);
    assert.equal(isCafAudio({ transferName: "Audio Message.CAF" }), true);
    assert.equal(isCafAudio({ path: "/a/b/Audio Message.caf" }), true);

    for (const other of [
        { uti: "public.mpeg-4-audio", mimeType: "audio/mp4", transferName: "Audio Message.m4a" },
        { uti: "public.mp3", mimeType: "audio/mpeg", transferName: "song.mp3" },
        { uti: "org.3gpp.adaptive-multi-rate-audio", mimeType: "audio/amr", transferName: "memo.amr" },
        { mimeType: "audio/aac", transferName: "x.aac", path: "/a/x.aac" },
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

test("the converter runs afconvert with an argument array inside a private temp folder, then caches", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const cacheDirectory = path.join(root, "cache", "voice-audio");
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, cacheDirectory, { afconvert: runner, timeoutMs: 1234 });

    const first = openSource(input);
    try {
        const converted = await converter.convert("guid-1", first);
        assert.ok(converted, "a CAF converts");
        assert.equal(converted.mimeType, "audio/mp4");
        assert.deepEqual(readConverted(converted), M4A_BYTES);
    } finally {
        fs.closeSync(first.fd);
    }

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.ok(Array.isArray(call.args), "afconvert receives an argument array (execFile, no shell)");
    assert.deepEqual(call.args.slice(0, 5), ["-f", "m4af", "-d", "aac", input]);
    const outputPath = call.args[5]!;
    assert.equal(call.args.length, 6);
    assert.equal(path.dirname(outputPath), call.options.outputDirectory);
    assert.equal(path.dirname(call.options.outputDirectory), cacheDirectory, "afconvert writes only its temp folder");
    assert.equal(call.options.inputPath, input);
    assert.equal(call.options.timeoutMs, 1234);
    assert.ok(call.options.maxBuffer > 0);

    // The temp folder is gone; one cache entry remains.
    const entries = cacheEntries(cacheDirectory);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /^[0-9a-f]{40}\.m4a$/);
    assert.equal(fs.statSync(path.join(cacheDirectory, entries[0]!)).mode & 0o777, 0o600);

    // Cache hit: no second afconvert run, same bytes.
    const second = openSource(input);
    try {
        const cached = await converter.convert("guid-1", second);
        assert.ok(cached);
        assert.deepEqual(readConverted(cached), M4A_BYTES);
    } finally {
        fs.closeSync(second.fd);
    }
    assert.equal(calls.length, 1, "the cache hit does not run afconvert");

    // A changed source file (new size/mtime) is a different cache key and converts again.
    fs.writeFileSync(input, Buffer.concat([CAF_BYTES, Buffer.from("MORE")]));
    const changed = openSource(input);
    try {
        const reconverted = await converter.convert("guid-1", changed);
        assert.ok(reconverted);
        fs.closeSync(reconverted.fd);
    } finally {
        fs.closeSync(changed.fd);
    }
    assert.equal(calls.length, 2);
});

test("afconvert failure, timeout or unusable output returns null, caches nothing and leaves no temp folder", async () => {
    const timeout = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL", code: null });
    const cases: Array<[string, Buffer | Error]> = [
        ["failure", Object.assign(new Error("Command failed"), { code: 1 })],
        ["timeout", timeout],
        ["not an MPEG-4 file", Buffer.from("caff-not-converted")],
        ["empty output", Buffer.alloc(0)]
    ];
    for (const [label, output] of cases) {
        const root = tmpRoot();
        const input = seedVoiceMemo(root);
        const cacheDirectory = path.join(root, "cache");
        const { runner, calls } = fakeAfconvert(output);
        const converter = new CafAudioConverter(silent, cacheDirectory, { afconvert: runner });
        const source = openSource(input);
        try {
            assert.equal(await converter.convert("guid", source), null, label);
        } finally {
            fs.closeSync(source.fd);
        }
        assert.equal(calls.length, 1, label);
        assert.deepEqual(cacheEntries(cacheDirectory), [], `${label}: nothing cached, temp folder removed`);
    }
});

test("an oversized source is served as stored without running afconvert", async () => {
    const root = tmpRoot();
    const input = seedVoiceMemo(root);
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), {
        afconvert: runner,
        maxSourceBytes: CAF_BYTES.length - 1
    });
    const source = openSource(input);
    try {
        assert.equal(await converter.convert("guid", source), null);
    } finally {
        fs.closeSync(source.fd);
    }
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
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner });
    const sources = [openSource(input), openSource(input), openSource(input)];
    try {
        const pending = sources.map(source => converter.convert("guid", source));
        await new Promise(resolve => setImmediate(resolve));
        release();
        const results = await Promise.all(pending);
        for (const result of results) {
            assert.ok(result);
            assert.deepEqual(readConverted(result), M4A_BYTES);
        }
    } finally {
        for (const source of sources) fs.closeSync(source.fd);
    }
    assert.equal(runs, 1);
});

test("the cache evicts least recently used entries beyond its entry and byte bounds", async () => {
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
        const input = seedVoiceMemo(root, `${guid}.caf`);
        const source = openSource(input);
        try {
            const converted = await converter.convert(guid, source);
            assert.ok(converted);
            fs.closeSync(converted.fd);
        } finally {
            fs.closeSync(source.fd);
        }
        // Each served entry's last-used time is the converter's clock, which orders eviction.
        names.push(...cacheEntries(cacheDirectory).filter(name => !names.includes(name)));
    }
    const remaining = cacheEntries(cacheDirectory);
    assert.equal(remaining.length, 2);
    assert.equal(remaining.includes(names[0]!), false, "the oldest entry was evicted");
    assert.ok(remaining.includes(names[2]!), "the newest entry stays");
});

test("the download route serves a voice message as converted audio/mp4 .m4a, with Range", async () => {
    const root = tmpRoot();
    const file = seedVoiceMemo(root);
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)").run(
        "voice",
        file,
        null,
        "Audio Message.caf"
    );
    const { runner, calls } = fakeAfconvert();
    const converter = new CafAudioConverter(silent, path.join(root, "cache"), { afconvert: runner });
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, path.join(root, "Attachments")),
        audioConverter: converter,
        auth: { password: "pw" }
    });
    try {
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
        assert.equal(calls.length, 1, "the second request is a cache hit");

        // Opt-out: the stored CAF, without touching the converter.
        const original = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/download?original=true",
            headers: PASSWORD_HEADERS
        });
        assert.equal(original.statusCode, 200);
        assert.deepEqual(original.rawPayload, CAF_BYTES);
        assert.equal(calls.length, 1);
    } finally {
        await app.close();
        db.close();
    }
});

test("the download route converts only CAF and serves the stored file when conversion fails", async () => {
    const root = tmpRoot();
    const voice = seedVoiceMemo(root);
    const m4a = seedVoiceMemo(root, "Recording.m4a", M4A_BYTES);
    const mp3Bytes = Buffer.concat([Buffer.from("ID3"), Buffer.from("MP3-AUDIO")]);
    const mp3 = seedVoiceMemo(root, "song.mp3", mp3Bytes);
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    const insert = db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)");
    insert.run("voice", voice, null, "Audio Message.caf");
    insert.run("m4a", m4a, "audio/mp4", "Recording.m4a");
    insert.run("mp3", mp3, "audio/mpeg", "song.mp3");

    const seen: string[] = [];
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, path.join(root, "Attachments")),
        audioConverter: {
            convert: async guid => {
                seen.push(guid);
                return null; // conversion failed
            }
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

        const fallback = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/voice/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(fallback.statusCode, 200);
        assert.deepEqual(fallback.rawPayload, CAF_BYTES, "a failed conversion serves the stored CAF");
        assert.deepEqual(seen, ["voice"]);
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

    const stored = serializeAttachment(
        { guid: "voice", uti: "com.apple.coreaudio-format", mime_type: null, transfer_name: "Audio Message.caf" },
        null,
        { storedTypes: true }
    );
    assert.equal(stored.mimeType, null, "an export of stored files keeps the stored description");
    assert.equal(stored.transferName, "Audio Message.caf");
    const exported = serializeMessage(
        { guid: "m", ROWID: 1 },
        {
            attachments: [{ guid: "voice", uti: "com.apple.coreaudio-format", transfer_name: "Audio Message.caf" }],
            storedAttachmentTypes: true
        }
    );
    assert.equal(exported.attachments?.[0]?.transferName, "Audio Message.caf");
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

import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { mountGroupPhotoRoutes } from "../src/api/groupPhotoRoutes";
import type { GroupPhotoRoutesDeps } from "../src/api/groupPhotoRoutes";
import {
    extractGroupPhotoGuid,
    isExactGroupChatGuid,
    GROUP_PHOTO_FAILURE_RETRY_MS,
    GROUP_PHOTO_MAX_SOURCE_BYTES,
    looksLikeGroupPhotoImage,
    resetGroupPhotoFailureMemo,
    resolveGroupPhotoJpeg,
    type GroupPhotoCommandRunner
} from "../src/data/imessage/groupPhoto";
import { RateLimiter } from "../src/api/auth";

const PHOTO_GUID = "at_0_6F1C2B3A-1234-4D5E-8F90-ABCDEF012345";
const GROUP_GUID = "any;+;chat123456789";
const PASSWORD_HEADERS = { authorization: "Bearer pw" };
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `bbd-groupphoto-`));
}

function binaryPlist(dictInnerXml: string): Buffer {
    const dir = tmpDir();
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const PHOTO_BLOB = binaryPlist(`<key>groupPhotoGuid</key><string>${PHOTO_GUID}</string>`);

function appWithPhoto(opts?: {
    blob?: Buffer | null;
    jpegBytes?: string;
    rateLimiter?: RateLimiter;
    attachments?: GroupPhotoRoutesDeps["attachments"];
}) {
    const cacheDir = tmpDir();
    if (opts?.jpegBytes !== undefined) fs.writeFileSync(path.join(cacheDir, `${PHOTO_GUID}.jpg`), opts.jpegBytes);
    const readGuids: string[] = [];
    const app = Fastify();
    mountGroupPhotoRoutes(app, {
        chatReader: {
            getPropertiesBlob: (guid: string) => {
                readGuids.push(guid);
                return opts && "blob" in opts ? (opts.blob ?? null) : PHOTO_BLOB;
            }
        },
        attachments: opts?.attachments ?? { openForRead: () => null },
        cacheDir,
        auth: { password: "pw", rateLimiter: opts?.rateLimiter }
    });
    return { app, readGuids };
}

const iconUrl = (guid: string) => `/api/v1/chat/${encodeURIComponent(guid)}/icon`;

test("serves the cached group photo JPEG with the photo id as ETag", async () => {
    const { app } = appWithPhoto({ jpegBytes: "JPEG-BYTES" });
    try {
        const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(res.headers["etag"], `"${PHOTO_GUID}"`);
        assert.match(res.headers["cache-control"] as string, /must-revalidate/);
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(res.body, "JPEG-BYTES");
    } finally {
        await app.close();
    }
});

test("If-None-Match on the photo id → 304 with no body; a stale tag gets the photo", async () => {
    const { app } = appWithPhoto({ jpegBytes: "JPEG-BYTES" });
    try {
        for (const inm of [`"${PHOTO_GUID}"`, `W/"${PHOTO_GUID}"`, `"old", "${PHOTO_GUID}"`]) {
            const res = await app.inject({
                method: "GET",
                url: iconUrl(GROUP_GUID),
                headers: { ...PASSWORD_HEADERS, "if-none-match": inm }
            });
            assert.equal(res.statusCode, 304, `for If-None-Match: ${inm}`);
            assert.equal(res.body, "");
        }
        const res = await app.inject({
            method: "GET",
            url: iconUrl(GROUP_GUID),
            headers: { ...PASSWORD_HEADERS, "if-none-match": `"at_0_old"` }
        });
        assert.equal(res.statusCode, 200);
    } finally {
        await app.close();
    }
});

test("serves only exact group chats, without reading anything for other chats", async () => {
    const { app, readGuids } = appWithPhoto({ jpegBytes: "JPEG-BYTES" });
    try {
        for (const guid of ["any;-;+15551234567", "iMessage;-;person@example.com", "RCS;-;+15551234567", "chat1"]) {
            const res = await app.inject({ method: "GET", url: iconUrl(guid), headers: PASSWORD_HEADERS });
            assert.equal(res.statusCode, 404, guid);
        }
        assert.deepEqual(readGuids, []);
        const legacy = await app.inject({
            method: "GET",
            url: iconUrl("iMessage;+;chat123"),
            headers: PASSWORD_HEADERS
        });
        assert.equal(legacy.statusCode, 200);
    } finally {
        await app.close();
    }
});

test("bad password → 404 (no password/guid oracle)", async () => {
    const { app } = appWithPhoto({ jpegBytes: "JPEG-BYTES" });
    try {
        for (const headers of [undefined, { authorization: "Bearer wrong" }]) {
            const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers });
            assert.equal(res.statusCode, 404);
        }
    } finally {
        await app.close();
    }
});

test("repeated bad passwords lock out with 403, even with the right password", async () => {
    const { app } = appWithPhoto({ jpegBytes: "JPEG-BYTES", rateLimiter: new RateLimiter(1, 60_000) });
    try {
        const wrong = { authorization: "Bearer wrong" };
        assert.equal((await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: wrong })).statusCode, 404);
        assert.equal((await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: wrong })).statusCode, 403);
        const right = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(right.statusCode, 403);
    } finally {
        await app.close();
    }
});

test("404 when the group has no photo, and when its file can't be read", async () => {
    for (const blob of [binaryPlist(`<key>pv</key><integer>34</integer>`), null]) {
        const { app } = appWithPhoto({ blob, jpegBytes: "JPEG-BYTES" });
        try {
            const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
            assert.equal(res.statusCode, 404);
        } finally {
            await app.close();
        }
    }
    const opened: string[] = [];
    const { app } = appWithPhoto({
        attachments: {
            openForRead: guid => {
                opened.push(guid);
                return null;
            }
        }
    });
    try {
        const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 404);
        assert.deepEqual(opened, [PHOTO_GUID]);
    } finally {
        await app.close();
    }
});

test("extractGroupPhotoGuid and isExactGroupChatGuid accept only safe, exact values", () => {
    assert.equal(extractGroupPhotoGuid(PHOTO_BLOB), PHOTO_GUID);
    assert.equal(extractGroupPhotoGuid(binaryPlist(`<key>groupPhotoGuid</key><string>a/b/../c</string>`)), null);
    assert.equal(extractGroupPhotoGuid(Buffer.from("bplist-but-junk")), null);
    assert.equal(extractGroupPhotoGuid(null), null);
    assert.equal(isExactGroupChatGuid("any;+;chat1"), true);
    assert.equal(isExactGroupChatGuid("iMessage;+;chat1"), true);
    assert.equal(isExactGroupChatGuid("any;-;+15551234567"), false);
    assert.equal(isExactGroupChatGuid("any;+;chat1/../x"), false);
});

test("looksLikeGroupPhotoImage recognises JPEG, PNG, GIF and HEIC by their first bytes", () => {
    assert.equal(looksLikeGroupPhotoImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), true);
    assert.equal(looksLikeGroupPhotoImage(PNG_HEAD), true);
    assert.equal(looksLikeGroupPhotoImage(Buffer.from("GIF89a......")), true);
    assert.equal(looksLikeGroupPhotoImage(Buffer.from("\0\0\0\x18ftypheic", "latin1")), true);
    assert.equal(looksLikeGroupPhotoImage(Buffer.from("\0\0\0\x18ftypisom", "latin1")), false);
    assert.equal(looksLikeGroupPhotoImage(Buffer.from("<html>not a picture")), false);
});

test("resolveGroupPhotoJpeg shrinks the photo once with sips and then serves the cache", async () => {
    const cacheDir = tmpDir();
    const calls: (readonly string[])[] = [];
    const runner: GroupPhotoCommandRunner = async args => {
        calls.push(args);
        if (args[0] === "-s") {
            const out = args[args.indexOf("--out") + 1]!;
            fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            return "";
        }
        return "  pixelWidth: 1024\n  pixelHeight: 768\n";
    };
    let reads = 0;
    const readSource = () => {
        reads += 1;
        return Buffer.concat([PNG_HEAD, Buffer.alloc(64)]);
    };
    const first = await resolveGroupPhotoJpeg({ cacheDir, photoGuid: PHOTO_GUID, readSource }, runner);
    assert.ok(first);
    assert.equal(first.fileName, `${PHOTO_GUID}.jpg`);
    // Header read first, then the shrink, then the read-back of the result.
    assert.deepEqual(calls[0]?.slice(0, 4), ["-g", "pixelWidth", "-g", "pixelHeight"]);
    assert.deepEqual(calls[1]?.slice(0, 5), ["-s", "format", "jpeg", "-Z", "512"]);
    assert.equal(calls.length, 3);
    // No temporary render folder is left behind.
    assert.deepEqual(fs.readdirSync(cacheDir), [`${PHOTO_GUID}.jpg`]);

    const second = await resolveGroupPhotoJpeg({ cacheDir, photoGuid: PHOTO_GUID, readSource }, runner);
    assert.ok(second);
    assert.equal(reads, 1);
    assert.equal(calls.length, 3);
});

test("resolveGroupPhotoJpeg refuses a non-picture or a failed render without caching", async () => {
    const cacheDir = tmpDir();
    let ran = 0;
    const runner: GroupPhotoCommandRunner = async () => {
        ran += 1;
        return "";
    };
    assert.equal(
        await resolveGroupPhotoJpeg(
            { cacheDir, photoGuid: PHOTO_GUID, readSource: () => Buffer.from("<html>not a picture</html>") },
            runner
        ),
        null
    );
    assert.equal(ran, 0);
    // sips can't even read the picture's size: nothing is rendered or cached.
    assert.equal(
        await resolveGroupPhotoJpeg(
            {
                cacheDir,
                photoGuid: "at_0_unreadable-photo",
                readSource: () => Buffer.concat([PNG_HEAD, Buffer.alloc(8)])
            },
            runner
        ),
        null
    );
    assert.equal(ran, 1);
    assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test("HEAD returns the headers of the cached photo with an empty body", async () => {
    const { app } = appWithPhoto({ jpegBytes: "JPEG-BYTES" });
    try {
        const res = await app.inject({ method: "HEAD", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["etag"], `"${PHOTO_GUID}"`);
        assert.equal(res.headers["content-length"], String("JPEG-BYTES".length));
        assert.equal(res.body, "");
    } finally {
        await app.close();
    }
});

test("a photo file over the source cap is refused before any byte is read", async () => {
    resetGroupPhotoFailureMemo();
    const dir = tmpDir();
    const filePath = path.join(dir, "big.png");
    // A real, small picture behind a descriptor that claims to be over the cap: without the cap the
    // route would read it and start sips.
    fs.writeFileSync(filePath, Buffer.concat([PNG_HEAD, Buffer.alloc(64)]));
    const fd = fs.openSync(filePath, "r");
    let renders = 0;
    const app = Fastify();
    mountGroupPhotoRoutes(app, {
        chatReader: { getPropertiesBlob: () => PHOTO_BLOB },
        attachments: {
            openForRead: () => ({
                path: filePath,
                mimeType: null,
                transferName: null,
                fd,
                size: GROUP_PHOTO_MAX_SOURCE_BYTES + 1
            })
        },
        cacheDir: tmpDir(),
        auth: { password: "pw" },
        renderCommand: async () => {
            renders += 1;
            return "pixelWidth: 10\npixelHeight: 10\n";
        }
    });
    try {
        const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 404);
        assert.equal(renders, 0, "sips never ran");
        assert.throws(() => fs.fstatSync(fd), "the route closed the descriptor");
    } finally {
        await app.close();
    }
});

test("a picture over the pixel limits never reaches the shrink run", async () => {
    resetGroupPhotoFailureMemo();
    for (const header of ["pixelWidth: 9000\npixelHeight: 100\n", "pixelWidth: 5000\npixelHeight: 5000\n"]) {
        const calls: (readonly string[])[] = [];
        const runner: GroupPhotoCommandRunner = async args => {
            calls.push(args);
            return header;
        };
        const result = await resolveGroupPhotoJpeg(
            { cacheDir: tmpDir(), photoGuid: PHOTO_GUID, readSource: () => Buffer.concat([PNG_HEAD, Buffer.alloc(8)]) },
            runner
        );
        assert.equal(result, null);
        assert.deepEqual(
            calls.map(args => args[0]),
            ["-g"]
        );
    }
});

test("a failed photo is not rendered again until the retry window passes", async () => {
    resetGroupPhotoFailureMemo();
    const cacheDir = tmpDir();
    let ran = 0;
    const runner: GroupPhotoCommandRunner = async () => {
        ran += 1;
        return "";
    };
    let clock = 1_000_000;
    const opts = { cacheDir, photoGuid: PHOTO_GUID, readSource: () => Buffer.concat([PNG_HEAD, Buffer.alloc(8)]) };
    assert.equal(await resolveGroupPhotoJpeg(opts, runner, () => clock), null);
    assert.equal(await resolveGroupPhotoJpeg(opts, runner, () => clock), null);
    assert.equal(ran, 1);
    clock += GROUP_PHOTO_FAILURE_RETRY_MS + 1;
    assert.equal(await resolveGroupPhotoJpeg(opts, runner, () => clock), null);
    assert.equal(ran, 2);
});

test("concurrent requests for one photo share a single render", async () => {
    resetGroupPhotoFailureMemo();
    const cacheDir = tmpDir();
    let shrinks = 0;
    const runner: GroupPhotoCommandRunner = async args => {
        if (args[0] === "-s") {
            shrinks += 1;
            await new Promise(resolve => setTimeout(resolve, 20));
            fs.writeFileSync(args[args.indexOf("--out") + 1]!, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            return "";
        }
        return "pixelWidth: 100\npixelHeight: 100\n";
    };
    const opts = { cacheDir, photoGuid: PHOTO_GUID, readSource: () => Buffer.concat([PNG_HEAD, Buffer.alloc(8)]) };
    const [a, b] = await Promise.all([resolveGroupPhotoJpeg(opts, runner), resolveGroupPhotoJpeg(opts, runner)]);
    assert.ok(a && b);
    assert.equal(shrinks, 1);
});

/** A real chat.db-shaped attachment table over a temp Attachments folder, read by the real streamer. */
function realStreamer(attachmentRoot: string, filename: string): AttachmentStreamer {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    db.prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name) VALUES (?, ?, NULL, NULL)").run(
        PHOTO_GUID,
        filename
    );
    return new AttachmentStreamer(db, attachmentRoot);
}

test(
    "serves a real PNG under Attachments through the real streamer and the sandboxed sips, as a ≤512 px JPEG",
    { skip: process.platform !== "darwin" },
    async () => {
        resetGroupPhotoFailureMemo();
        const root = tmpDir();
        const png = path.join(root, "GroupPhotoImage");
        execFileSync("/usr/bin/sips", [
            "-s",
            "format",
            "png",
            "-Z",
            "1024",
            "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns",
            "--out",
            png
        ]);
        const app = Fastify();
        mountGroupPhotoRoutes(app, {
            chatReader: { getPropertiesBlob: () => PHOTO_BLOB },
            attachments: realStreamer(root, png),
            cacheDir: tmpDir(),
            auth: { password: "pw" }
        });
        try {
            const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
            assert.equal(res.statusCode, 200);
            assert.match(res.headers["content-type"] as string, /image\/jpeg/);
            const out = path.join(tmpDir(), "out.jpg");
            fs.writeFileSync(out, res.rawPayload);
            const info = execFileSync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", out], {
                encoding: "utf8"
            });
            assert.match(info, /pixelWidth: 512/);
            assert.match(info, /pixelHeight: 512/);
            assert.match(info, /format: jpeg/);
        } finally {
            await app.close();
        }
    }
);

test("a group photo symlinked out of the Attachments folder is not served", async () => {
    resetGroupPhotoFailureMemo();
    const root = tmpDir();
    const outside = path.join(tmpDir(), "secret.png");
    fs.writeFileSync(outside, Buffer.concat([PNG_HEAD, Buffer.alloc(64)]));
    const link = path.join(root, "GroupPhotoImage");
    fs.symlinkSync(outside, link);
    let renders = 0;
    const app = Fastify();
    mountGroupPhotoRoutes(app, {
        chatReader: { getPropertiesBlob: () => PHOTO_BLOB },
        attachments: realStreamer(root, link),
        cacheDir: tmpDir(),
        auth: { password: "pw" },
        // Without the streamer's containment check the outside picture would be read and rendered.
        renderCommand: async () => {
            renders += 1;
            return "pixelWidth: 10\npixelHeight: 10\n";
        }
    });
    try {
        const res = await app.inject({ method: "GET", url: iconUrl(GROUP_GUID), headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 404);
        assert.equal(renders, 0, "the outside file never reached sips");
    } finally {
        await app.close();
    }
});

test("a photo file that isn't there yet is not remembered as a failure", async () => {
    resetGroupPhotoFailureMemo();
    const cacheDir = tmpDir();
    let available = false;
    const runner: GroupPhotoCommandRunner = async args => {
        if (args[0] === "-s") {
            fs.writeFileSync(args[args.indexOf("--out") + 1]!, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            return "";
        }
        return "pixelWidth: 100\npixelHeight: 100\n";
    };
    const opts = {
        cacheDir,
        photoGuid: PHOTO_GUID,
        readSource: () => (available ? Buffer.concat([PNG_HEAD, Buffer.alloc(8)]) : null)
    };
    assert.equal(await resolveGroupPhotoJpeg(opts, runner), null);
    available = true;
    assert.ok(await resolveGroupPhotoJpeg(opts, runner), "the photo renders as soon as its file appears");
});

test("at most two photos render at once across different groups", async () => {
    resetGroupPhotoFailureMemo();
    let running = 0;
    let peak = 0;
    const runner: GroupPhotoCommandRunner = async args => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise(resolve => setTimeout(resolve, 15));
        running -= 1;
        if (args[0] === "-s") fs.writeFileSync(args[args.indexOf("--out") + 1]!, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return "pixelWidth: 100\npixelHeight: 100\n";
    };
    const results = await Promise.all(
        [1, 2, 3, 4, 5].map(i =>
            resolveGroupPhotoJpeg(
                {
                    cacheDir: tmpDir(),
                    photoGuid: `at_0_parallel-photo-${i}`,
                    readSource: () => Buffer.concat([PNG_HEAD, Buffer.alloc(8)])
                },
                runner
            )
        )
    );
    assert.ok(results.every(Boolean));
    assert.equal(peak, 2);
});

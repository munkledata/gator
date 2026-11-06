/**
 * Live Photos: Messages keeps a still's motion clip as a same-name ".MOV" beside it, with no
 * attachment row of its own. The still's GUID finds it, the attachment list marks it with
 * hasLivePhoto, and GET /attachment/:guid/live streams it through the ordinary file checks.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { AttachmentDimensionService, LIVE_PHOTO_RECHECK_MS } from "../src/data/imessage/attachmentDimensions";
import { mountAttachmentRoutes } from "../src/api/attachmentRoutes";
import { serializeAttachment } from "../src/serialize/attachmentSerializer";

const PASSWORD_HEADERS = { authorization: "Bearer pw" };
// A QuickTime header (ftyp, brand "qt  ") followed by recognisable clip bytes.
const CLIP_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x14]),
    Buffer.from("ftypqt  \u0000\u0000\u0000\u0000qt  ", "latin1"),
    Buffer.from("LIVE-PHOTO-CLIP-CANARY motion bytes")
]);
const STILL_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

const roots: string[] = [];
after(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * An Attachments root holding: a Live Photo (still + clip, one folder), a plain still, a video,
 * a still whose ".MOV" is a symlink to a file outside the root, a still whose ".MOV" is a symlink
 * to the still itself, and a still whose ".MOV" is a folder.
 */
function fixture() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-live-photo-"));
    roots.push(base);
    const root = path.join(base, "Attachments");
    const folder = (name: string) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    };
    const live = folder("aa/live");
    fs.writeFileSync(path.join(live, "IMG_0001.HEIC"), STILL_BYTES);
    fs.writeFileSync(path.join(live, "IMG_0001.MOV"), CLIP_BYTES);
    fs.mkdirSync(path.join(live, "IMG_0001.pvt"));
    const plain = folder("bb/plain");
    fs.writeFileSync(path.join(plain, "IMG_0002.jpeg"), STILL_BYTES);
    const video = folder("cc/video");
    fs.writeFileSync(path.join(video, "clip.mov"), CLIP_BYTES);
    const outside = path.join(base, "outside.MOV");
    fs.writeFileSync(outside, CLIP_BYTES);
    const escape = folder("dd/escape");
    fs.writeFileSync(path.join(escape, "IMG_0004.HEIC"), STILL_BYTES);
    fs.symlinkSync(outside, path.join(escape, "IMG_0004.MOV"));
    const self = folder("ee/self");
    fs.writeFileSync(path.join(self, "IMG_0005.HEIC"), STILL_BYTES);
    fs.symlinkSync(path.join(self, "IMG_0005.HEIC"), path.join(self, "IMG_0005.MOV"));
    const notFile = folder("ff/folder");
    fs.writeFileSync(path.join(notFile, "IMG_0006.HEIC"), STILL_BYTES);
    fs.mkdirSync(path.join(notFile, "IMG_0006.MOV"));

    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    const insert = db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)");
    insert.run("att-live", path.join(live, "IMG_0001.HEIC"), "image/heic", "IMG_0001.HEIC");
    insert.run("att-plain", path.join(plain, "IMG_0002.jpeg"), "image/jpeg", "IMG_0002.jpeg");
    insert.run("att-video", path.join(video, "clip.mov"), "video/quicktime", "clip.mov");
    insert.run("att-escape", path.join(escape, "IMG_0004.HEIC"), "image/heic", "IMG_0004.HEIC");
    insert.run("att-self", path.join(self, "IMG_0005.HEIC"), "image/heic", "IMG_0005.HEIC");
    insert.run("att-folder", path.join(notFile, "IMG_0006.HEIC"), "image/heic", "IMG_0006.HEIC");
    const streamer = new AttachmentStreamer(db, root);
    return { streamer, root: fs.realpathSync(root), live: fs.realpathSync(live) };
}

test("the clip beside a still is found by the still's GUID and described as QuickTime", () => {
    const { streamer, live } = fixture();
    assert.deepEqual(streamer.resolveLivePhoto("att-live"), {
        path: path.join(live, "IMG_0001.MOV"),
        mimeType: "video/quicktime",
        transferName: "IMG_0001.MOV",
        uti: "com.apple.quicktime-movie"
    });
    const opened = streamer.openLivePhotoForRead("att-live");
    assert.ok(opened);
    assert.equal(opened.size, CLIP_BYTES.length);
    fs.closeSync(opened.fd);
});

test("no clip for a plain still, a video, an unknown GUID, or a clip that leaves the root, is the still, or is a folder", () => {
    const { streamer } = fixture();
    for (const guid of ["att-plain", "att-video", "att-missing", "att-escape", "att-self", "att-folder"]) {
        assert.equal(streamer.resolveLivePhoto(guid), null, guid);
        assert.equal(streamer.openLivePhotoForRead(guid), null, guid);
    }
});

test("the attachment list marks only a Live Photo, and finds a clip that lands later", async () => {
    const { streamer, root } = fixture();
    let now = 1_000_000;
    let clipLookups = 0;
    const resolver = {
        resolve: (guid: string) => streamer.resolve(guid),
        livePhotoClipPath: (stillPath: string) => {
            clipLookups += 1;
            return streamer.livePhotoClipPath(stillPath);
        }
    };
    const dims = new AttachmentDimensionService(
        resolver,
        { dimensions: async () => ({ width: 4, height: 3 }) },
        { now: () => now }
    );
    const rows = [
        { guid: "att-live", mime_type: "image/heic" },
        { guid: "att-plain", mime_type: "image/jpeg" }
    ];
    const first = await dims.dimensionsFor(rows);
    assert.deepEqual(first.get("att-live"), { width: 4, height: 3, livePhoto: true });
    assert.deepEqual(first.get("att-plain"), { width: 4, height: 3 });

    const live = serializeAttachment({ guid: "att-live", mime_type: "image/heic" }, first.get("att-live"));
    assert.equal(live.hasLivePhoto, true);
    const plain = serializeAttachment({ guid: "att-plain", mime_type: "image/jpeg" }, first.get("att-plain"));
    assert.equal("hasLivePhoto" in plain, false, "other attachments keep the exact old shape");

    assert.equal(clipLookups, 2, "one clip lookup per still, inside the single-flight read");

    // The plain still's clip finishes downloading after its size was cached. Lists inside the
    // re-check window cost no lookup at all; the first list after it finds the clip.
    fs.writeFileSync(path.join(root, "bb/plain/IMG_0002.MOV"), CLIP_BYTES);
    now += LIVE_PHOTO_RECHECK_MS - 1;
    const soon = await dims.dimensionsFor(rows);
    assert.deepEqual(soon.get("att-plain"), { width: 4, height: 3 });
    assert.equal(clipLookups, 2, "a cached answer inside the window looks nothing up");

    now += 1;
    const second = await dims.dimensionsFor(rows);
    assert.deepEqual(second.get("att-plain"), { width: 4, height: 3, livePhoto: true });
    assert.equal(clipLookups, 3, "only the still without a clip is looked at again");
    await dims.dimensionsFor(rows);
    assert.equal(clipLookups, 3, "a found clip is never looked up again");
});

test("a resolver without the Live Photo check leaves dimensions exactly as before", async () => {
    const dims = new AttachmentDimensionService(
        { resolve: () => ({ path: "/att/x", mimeType: "image/jpeg" }) },
        { dimensions: async () => ({ width: 1, height: 2 }) }
    );
    const result = await dims.dimensionsFor([{ guid: "x", mime_type: "image/jpeg" }]);
    assert.deepEqual(result.get("x"), { width: 1, height: 2 });
});

async function server() {
    const { streamer } = fixture();
    const opened: number[] = [];
    const recording = {
        resolve: (guid: string) => streamer.resolve(guid),
        openForRead: (guid: string) => streamer.openForRead(guid),
        openLivePhotoForRead: (guid: string) => {
            const location = streamer.openLivePhotoForRead(guid);
            if (location) opened.push(location.fd);
            return location;
        }
    } as unknown as AttachmentStreamer;
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: recording, auth: { password: "pw" } });
    return { app, opened };
}

async function assertClosed(fds: number[]): Promise<void> {
    for (const fd of fds) {
        const deadline = Date.now() + 1_000;
        for (;;) {
            try {
                fs.fstatSync(fd);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EBADF") break;
                throw error;
            }
            if (Date.now() > deadline) assert.fail(`descriptor ${fd} was left open`);
            await new Promise<void>(resolve => setImmediate(resolve));
        }
    }
}

test("GET /live streams the clip privately, whole or by range, and closes it", async () => {
    const { app, opened } = await server();
    try {
        const whole = await app.inject({ url: "/api/v1/attachment/att-live/live", headers: PASSWORD_HEADERS });
        assert.equal(whole.statusCode, 200);
        assert.equal(whole.headers["content-type"], "video/quicktime");
        assert.equal(whole.headers["content-length"], String(CLIP_BYTES.length));
        assert.equal(whole.headers["content-disposition"], 'inline; filename="IMG_0001.MOV"');
        assert.equal(whole.headers["accept-ranges"], "bytes");
        assert.equal(whole.headers["cache-control"], "private, no-store");
        assert.equal(whole.headers["x-content-type-options"], "nosniff");
        assert.deepEqual(whole.rawPayload, CLIP_BYTES);
        assert.equal(whole.rawPayload.includes(STILL_BYTES), false, "never the still");

        const part = await app.inject({
            url: "/api/v1/attachment/att-live/live",
            headers: { ...PASSWORD_HEADERS, range: "bytes=4-11" }
        });
        assert.equal(part.statusCode, 206);
        assert.equal(part.headers["content-range"], `bytes 4-11/${CLIP_BYTES.length}`);
        assert.deepEqual(part.rawPayload, CLIP_BYTES.subarray(4, 12));

        // HEAD is not offered: answering it would mean opening the clip.
        const head = await app.inject({
            method: "HEAD",
            url: "/api/v1/attachment/att-live/live",
            headers: PASSWORD_HEADERS
        });
        assert.equal(head.statusCode, 404);
        assert.equal(opened.length, 2, "HEAD opened nothing");
        await assertClosed(opened);
    } finally {
        await app.close();
    }
});

test("GET /live answers 404 for no clip and for a wrong password, alike", async () => {
    const { app, opened } = await server();
    try {
        for (const guid of ["att-plain", "att-video", "att-missing", "att-escape"]) {
            const response = await app.inject({ url: `/api/v1/attachment/${guid}/live`, headers: PASSWORD_HEADERS });
            assert.equal(response.statusCode, 404, guid);
            assert.equal(response.rawPayload.includes(Buffer.from("LIVE-PHOTO-CLIP-CANARY")), false, guid);
        }
        const wrong = await app.inject({
            url: "/api/v1/attachment/att-live/live",
            headers: { authorization: "Bearer nope" }
        });
        assert.equal(wrong.statusCode, 404, "a wrong password looks like no clip");
        assert.deepEqual(opened, [], "nothing was opened for any of them");
    } finally {
        await app.close();
    }
});

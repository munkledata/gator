import { after, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { mountAttachmentRoutes, VIDEO_POSTER_UNAVAILABLE_ERROR } from "../src/api/attachmentRoutes";
import type { VideoPoster, VideoPosterFailure, VideoPosterMaker } from "../src/data/imessage/videoPoster";
import { TestBackendHost } from "./support/TestBackendHost";

const PASSWORD_HEADERS = { authorization: "Bearer pw" };
const ATTACHMENT_CSP = "default-src 'none'; sandbox";
const POSTER_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
// The video file's own bytes. No answer from the poster route may ever contain them.
const VIDEO_BYTES = Buffer.from("VIDEO-BYTES-CANARY the original movie that must never be sent");

const roots: string[] = [];
after(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-poster-route-"));
    roots.push(root);
    return root;
}

/** An attachment table with one video, one picture and one entry outside the attachment root. */
function attachments(root: string): { streamer: AttachmentStreamer; videoPath: string; opened: number[] } {
    const videoPath = path.join(root, "clip.mov");
    fs.writeFileSync(videoPath, VIDEO_BYTES);
    const picturePath = path.join(root, "pic.png");
    fs.writeFileSync(picturePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    const insert = db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)");
    insert.run("att-video", videoPath, "video/quicktime", "clip.mov");
    insert.run("att-picture", picturePath, "image/png", "pic.png");
    const real = new AttachmentStreamer(db, root);
    // Record every descriptor the route opens, so each branch can be checked for closing it.
    const opened: number[] = [];
    const streamer = {
        resolve: (guid: string) => real.resolve(guid),
        openForRead: (guid: string) => {
            const location = real.openForRead(guid);
            if (location) opened.push(location.fd);
            return location;
        }
    } as unknown as AttachmentStreamer;
    return { streamer, videoPath: fs.realpathSync(videoPath), opened };
}

type Outcome = "poster" | VideoPosterFailure["failure"];

/** A maker that answers with `outcome` and records each call. */
function fakeMaker(
    root: string,
    outcome: Outcome
): { maker: Pick<VideoPosterMaker, "make">; calls: [string, number?][] } {
    const calls: [string, number?][] = [];
    const maker = {
        async make(videoPath: string, side?: number): Promise<VideoPoster | VideoPosterFailure> {
            calls.push([videoPath, side]);
            if (outcome !== "poster") return { failure: outcome };
            const file = path.join(root, `poster-${calls.length}.jpg`);
            fs.writeFileSync(file, POSTER_JPEG);
            const fd = fs.openSync(file, "r");
            fs.unlinkSync(file);
            return { stream: fs.createReadStream(file, { fd, autoClose: true }), fd, mimeType: "image/jpeg" };
        }
    };
    return { maker, calls };
}

async function app(root: string, outcome: Outcome | "no-maker") {
    const { streamer, videoPath, opened } = attachments(root);
    const fake = outcome === "no-maker" ? undefined : fakeMaker(root, outcome);
    const server = Fastify();
    mountAttachmentRoutes(server, { streamer, videoPosters: fake?.maker, auth: { password: "pw" } });
    return { server, videoPath, opened, calls: fake?.calls ?? [] };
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

function assertNoVideoBytes(body: Buffer, contentType: unknown): void {
    assert.equal(body.includes(VIDEO_BYTES), false, "the poster route sent the video itself");
    assert.equal(String(contentType ?? "").startsWith("video/"), false);
}

test("a video attachment's poster is a private, complete JPEG with its size", async () => {
    const root = scratch();
    const { server, videoPath, opened, calls } = await app(root, "poster");
    try {
        const response = await server.inject({ url: "/api/v1/attachment/att-video/poster", headers: PASSWORD_HEADERS });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "image/jpeg");
        assert.equal(response.headers["content-length"], String(POSTER_JPEG.length));
        assert.equal(response.headers["transfer-encoding"], undefined, "a plain answer, not chunked");
        assert.equal(response.headers["content-disposition"], 'inline; filename="poster.jpg"');
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-security-policy"], ATTACHMENT_CSP);
        assert.equal(response.headers["cache-control"], "private, no-store");
        assert.equal(response.headers["referrer-policy"], "no-referrer");
        assert.deepEqual(response.rawPayload, POSTER_JPEG);
        assert.deepEqual(calls, [[videoPath, 512]], "the maker gets the checked path and the default size");
        await assertClosed(opened);
    } finally {
        await server.close();
    }
});

test("the width is clamped to 64-1024, and anything that is not a number means 512", async () => {
    const root = scratch();
    const { server, calls } = await app(root, "poster");
    try {
        for (const width of ["100", "10", "5000", "300.7", "abc", ""]) {
            const response = await server.inject({
                url: `/api/v1/attachment/att-video/poster?width=${width}`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 200, width);
        }
        assert.deepEqual(
            calls.map(call => call[1]),
            [100, 64, 1024, 300, 512, 512]
        );
    } finally {
        await server.close();
    }
});

test("there is no poster for a picture, an unknown attachment, a bad login, or with previews off", async () => {
    const root = scratch();
    const withMaker = await app(root, "poster");
    const withoutMaker = await app(scratch(), "no-maker");
    try {
        const cases: Array<[typeof withMaker, string, Record<string, string>]> = [
            [withMaker, "/api/v1/attachment/att-picture/poster", PASSWORD_HEADERS],
            [withMaker, "/api/v1/attachment/no-such-guid/poster", PASSWORD_HEADERS],
            [withMaker, "/api/v1/attachment/att-video/poster", { authorization: "Bearer wrong" }],
            [withMaker, "/api/v1/attachment/att-video/poster", {}],
            [withoutMaker, "/api/v1/attachment/att-video/poster", PASSWORD_HEADERS]
        ];
        for (const [target, url, headers] of cases) {
            const response = await target.server.inject({ url, headers });
            assert.equal(response.statusCode, 404, `${url} ${JSON.stringify(headers)}`);
            assert.equal(response.json().status, 404);
            assertNoVideoBytes(response.rawPayload, response.headers["content-type"]);
        }
        assert.deepEqual(withMaker.calls, [], "the maker never runs for these requests");
        await assertClosed([...withMaker.opened, ...withoutMaker.opened]);
    } finally {
        await withMaker.server.close();
        await withoutMaker.server.close();
    }
});

test("a video no poster can be made from is 404; busy or a passing failure is a retryable 503", async () => {
    const cases: Array<[Outcome, number]> = [
        ["unreadable", 404],
        ["busy", 503],
        ["transient", 503]
    ];
    for (const [outcome, status] of cases) {
        const { server, opened, calls } = await app(scratch(), outcome);
        try {
            const response = await server.inject({
                url: "/api/v1/attachment/att-video/poster",
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, status, outcome);
            assert.equal(calls.length, 1);
            assertNoVideoBytes(response.rawPayload, response.headers["content-type"]);
            const body = response.json();
            if (status === 503) {
                assert.equal(body.error.type, VIDEO_POSTER_UNAVAILABLE_ERROR);
                assert.equal(body.error.retryable, true);
            } else {
                assert.equal(body.status, 404);
                assert.equal(body.error?.type, undefined, "an unreadable video looks like any missing poster");
            }
            await assertClosed(opened);
        } finally {
            await server.close();
        }
    }
});

test("HEAD is not offered, so it never makes a poster", async () => {
    const root = scratch();
    const { server, calls } = await app(root, "poster");
    try {
        const response = await server.inject({
            method: "HEAD",
            url: "/api/v1/attachment/att-video/poster",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 404);
        assert.deepEqual(calls, []);
    } finally {
        await server.close();
    }
});

test("a real server advertises video previews, and serves the route, only when started with the program", async () => {
    const program = fileURLToPath(
        new URL("../../server/appResources/macos/tools/gator-video-poster/arm64/gator-video-poster", import.meta.url)
    );
    const serverInfo = async (host: TestBackendHost) =>
        ((await (await host.fetch("/api/v1/server/info", {}, "password")).json()) as { data: Record<string, unknown> })
            .data;

    const plain = await TestBackendHost.create();
    try {
        assert.equal((await serverInfo(plain)).supports_video_poster, false);
    } finally {
        await plain.close();
    }

    // The fixture seeds one real attachment, a picture (synthetic-attachment, image/png).
    const withProgram = await TestBackendHost.create({ messageBackupFixture: true, videoPosterBinPath: program });
    try {
        assert.equal((await serverInfo(withProgram)).supports_video_poster, true);
        const download = await withProgram.fetch("/api/v1/attachment/synthetic-attachment/download", {}, "password");
        assert.equal(download.status, 200, "the fixture picture exists and is readable");
        const pictureBytes = Buffer.from(await download.arrayBuffer());

        // A picture has no poster, and the route never falls back to the picture's own bytes.
        const picturePoster = await withProgram.fetch("/api/v1/attachment/synthetic-attachment/poster", {}, "password");
        assert.equal(picturePoster.status, 404);
        assert.equal(Buffer.from(await picturePoster.arrayBuffer()).includes(pictureBytes), false);

        // Through the daemon's own auth layer, an unknown attachment and a missing login look the same.
        for (const [guid, auth] of [
            ["no-such-guid", "password"],
            ["synthetic-attachment", "none"]
        ] as const) {
            const response = await withProgram.fetch(`/api/v1/attachment/${guid}/poster`, {}, auth);
            assert.equal(response.status, 404, `${guid} ${auth}`);
        }
    } finally {
        await withProgram.close();
    }
});

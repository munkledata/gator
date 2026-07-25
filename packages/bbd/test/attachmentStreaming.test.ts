import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachmentStreamer } from "../src/data/imessage/AttachmentStreamer";
import { mountAttachmentRoutes } from "../src/api/attachmentRoutes";
import { ImageProcessor, type SipsRunner } from "../src/data/imessage/imageProcessing";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

/** A fake `sips` that reports 640x480 for -g and writes "TRANSFORMED" to the --out path. */
const fakeSips: SipsRunner = async args => {
    if (args.includes("pixelWidth")) return "pixelWidth: 640\npixelHeight: 480\n";
    const outIdx = args.indexOf("--out");
    if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1]!, "TRANSFORMED");
    return "";
};

/** A `sips` that answers -g dimension probes but REJECTS the transform (`--out`) invocation. */
const failingSips: SipsRunner = async args => {
    if (args.includes("--out")) throw new Error("sips: transform failed");
    if (args.includes("pixelWidth")) return "pixelWidth: 640\npixelHeight: 480\n";
    return "";
};

function tmpRoot(): string {
    const root = path.join(os.tmpdir(), `bbd-att-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(root, { recursive: true });
    return root;
}

function seed(root: string, filePath: string) {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)");
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)")
        .run("att-ok", filePath, "image/png", "pic.png");
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)")
        .run("att-escape", "/etc/passwd", "text/plain", "passwd"); // outside the root
    return new AttachmentStreamer(db, root);
}

test("resolve returns the path for an attachment inside the root", () => {
    const root = tmpRoot();
    const file = path.join(root, "abc", "pic.png");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "PNGDATA");
    try {
        const loc = seed(root, file).resolve("att-ok");
        assert.ok(loc);
        // The streamer now returns the realpath-canonicalized location (it streams the
        // symlink-resolved real file, never the lexical path), so compare against realpath.
        assert.equal(loc!.path, fs.realpathSync(file));
        assert.equal(loc!.mimeType, "image/png");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("resolve refuses a path outside the attachments root (traversal guard)", () => {
    const root = tmpRoot();
    try {
        assert.equal(seed(root, path.join(root, "x")).resolve("att-escape"), null);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("resolve refuses a symlink inside the root that points outside it (audit F23)", () => {
    const root = tmpRoot();
    const outsideDir = tmpRoot(); // a sibling temp dir, NOT under root
    const secret = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secret, "TOPSECRET");
    // A symlink that lives INSIDE the root but whose target escapes it. A lexical guard
    // (the path "inside.png" is under root) would pass; the realpath guard must reject.
    const link = path.join(root, "inside.png");
    fs.symlinkSync(secret, link);
    try {
        const db = new Database(":memory:");
        db.exec(
            "CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
        );
        db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)").run(
            "att-symlink",
            link,
            "image/png",
            "inside.png"
        );
        const streamer = new AttachmentStreamer(db, root);
        assert.equal(streamer.resolve("att-symlink"), null, "symlink target outside the root is refused");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test("resolve returns null for an unknown guid or missing file", () => {
    const root = tmpRoot();
    try {
        const streamer = seed(root, path.join(root, "missing.png"));
        assert.equal(streamer.resolve("nope"), null);
        assert.equal(streamer.resolve("att-ok"), null); // file doesn't exist
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the download route streams bytes with auth, 404 without (no oracle), 404 unknown", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, "PNGBYTES");
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw" } });
    try {
        // Unauthenticated now returns 404 (not 401) so the route is NOT a password oracle —
        // indistinguishable from a missing attachment (audit F8).
        const unauth = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download" });
        assert.equal(unauth.statusCode, 404);

        const ok = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw" });
        assert.equal(ok.statusCode, 200);
        assert.equal(ok.body, "PNGBYTES");
        assert.match(ok.headers["content-type"] as string, /image\/png/);

        // A wrong password and an unknown guid are INDISTINGUISHABLE (both 404).
        const wrongPw = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=nope" });
        assert.equal(wrongPw.statusCode, 404);
        const missing = await app.inject({ method: "GET", url: "/api/v1/attachment/nope/download?password=pw" });
        assert.equal(missing.statusCode, 404);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download honors an HTTP Range request with a 206 partial response", async () => {
    const root = tmpRoot();
    const file = path.join(root, "vid.bin");
    fs.writeFileSync(file, "0123456789"); // 10 bytes
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw" } });
    try {
        // Full request advertises range support.
        const full = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw" });
        assert.equal(full.statusCode, 200);
        assert.equal(full.headers["accept-ranges"], "bytes");
        assert.equal(full.headers["content-length"], "10");

        // bytes=2-5 → inclusive "2345".
        const mid = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?password=pw",
            headers: { range: "bytes=2-5" }
        });
        assert.equal(mid.statusCode, 206);
        assert.equal(mid.headers["content-range"], "bytes 2-5/10");
        assert.equal(mid.headers["content-length"], "4");
        assert.equal(mid.body, "2345");

        // Suffix bytes=-3 → last 3 bytes "789".
        const suffix = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?password=pw",
            headers: { range: "bytes=-3" }
        });
        assert.equal(suffix.statusCode, 206);
        assert.equal(suffix.headers["content-range"], "bytes 7-9/10");
        assert.equal(suffix.body, "789");

        // Unsatisfiable range → 416 with the valid extent.
        const bad = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?password=pw",
            headers: { range: "bytes=50-60" }
        });
        assert.equal(bad.statusCode, 416);
        assert.equal(bad.headers["content-range"], "bytes */10");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= transcodes/resizes an image via sips and streams the result", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, "ORIGINALPNG");
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, fakeSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw&width=100&format=jpeg" });
        assert.equal(r.statusCode, 200);
        assert.equal(r.body, "TRANSFORMED", "served the sips output, not the original");
        assert.match(r.headers["content-type"] as string, /image\/jpeg/);

        // Resize WITHOUT a format keeps the ORIGINAL mime (att-ok is image/png) — not a
        // re-guessed "jpg" -> application/octet-stream (regression guard for the review finding).
        const noFormat = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw&width=100" });
        assert.equal(noFormat.statusCode, 200);
        assert.equal(noFormat.body, "TRANSFORMED");
        assert.match(noFormat.headers["content-type"] as string, /image\/png/);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= falls back to the ORIGINAL untouched bytes when sips fails", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, "ORIGINALPNG");
    const app = Fastify();
    // failingSips throws on the transform (--out) call, so transform() degrades to null and the
    // route must serve the original bytes with the original mime — not TRANSFORMED, not a 500.
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, failingSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw&width=100&format=jpeg" });
        assert.equal(r.statusCode, 200);
        assert.equal(r.body, "ORIGINALPNG", "sips failure degrades to the original bytes, not the transform");
        assert.match(r.headers["content-type"] as string, /image\/png/, "original mime preserved on fallback");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= against a NON-image ignores the transform and streams raw bytes", async () => {
    const root = tmpRoot();
    const file = path.join(root, "notes.txt");
    fs.writeFileSync(file, "PLAINTEXT");
    const db = new Database(":memory:");
    db.exec("CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)");
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)")
        .run("att-txt", file, "text/plain", "notes.txt");
    const app = Fastify();
    // fakeSips would write "TRANSFORMED" if invoked; the route must NOT invoke it for a non-image,
    // so the body staying "PLAINTEXT" proves the `startsWith("image/")` gate short-circuited.
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, root),
        imageProcessor: new ImageProcessor(silent, fakeSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({ method: "GET", url: "/api/v1/attachment/att-txt/download?password=pw&width=100&format=jpeg" });
        assert.equal(r.statusCode, 200);
        assert.equal(r.body, "PLAINTEXT", "non-image ignores the transform param and streams raw bytes");
        assert.match(r.headers["content-type"] as string, /text\/plain/, "original mime preserved");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("ImageProcessor.transform returns the temp DIR (for cleanup) and preserves source mime when not transcoding", async () => {
    const src = path.join(os.tmpdir(), `bbd-src-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(src, "PNG");
    try {
        const r = await new ImageProcessor(silent, fakeSips).transform(src, { width: 50 }, "image/png");
        assert.ok(r);
        assert.equal(r!.mimeType, "image/png", "no ?format -> keep the original mime (not octet-stream)");
        assert.ok(fs.existsSync(r!.dir), "temp dir is returned so the caller can remove it");
        assert.ok(fs.existsSync(r!.path));
        fs.rmSync(r!.dir, { recursive: true, force: true });
        assert.equal(fs.existsSync(r!.dir), false, "removing the returned dir leaves nothing behind");
    } finally {
        fs.rmSync(src, { force: true });
    }
});

test("metadata returns byte size + pixel dimensions for an image", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, "PNGBYTES"); // 8 bytes
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, fakeSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/metadata?password=pw" });
        assert.equal(r.statusCode, 200);
        const body = JSON.parse(r.body) as { data: { size: number; width: number; height: number; mimeType: string } };
        assert.equal(body.data.size, 8);
        assert.equal(body.data.width, 640);
        assert.equal(body.data.height, 480);
        assert.equal(body.data.mimeType, "image/png");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the download route locks out after repeated bad passwords (audit F8)", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, "PNGBYTES");
    const app = Fastify();
    const rateLimiter = new RateLimiter(3, 60_000);
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw", rateLimiter } });
    try {
        // Three bad attempts (404), then the key is locked → 403 even with the right password.
        for (let i = 0; i < 3; i++) {
            const r = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=bad" });
            assert.equal(r.statusCode, 404);
        }
        const locked = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download?password=pw" });
        assert.equal(locked.statusCode, 403, "locked out after too many failures");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

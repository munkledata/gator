import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import Fastify, { type InjectOptions } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    AttachmentStreamer,
    type AttachmentStreamerOptions
} from "../src/data/imessage/AttachmentStreamer";
import { mountAttachmentRoutes } from "../src/api/attachmentRoutes";
import {
    ImageProcessor as ProductionImageProcessor,
    type ImageProcessingFs,
    type SipsRunner
} from "../src/data/imessage/imageProcessing";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const PASSWORD_HEADERS = { authorization: "Bearer pw" };
const TEST_PRIVATE_TEMPORARY_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-image-private-tmp-"));

after(() => fs.rmSync(TEST_PRIVATE_TEMPORARY_DIRECTORY, { recursive: true, force: true }));

/** Preserve the pre-migration test call shape while keeping production scratch ownership required. */
class ImageProcessor extends ProductionImageProcessor {
    constructor(logger: Logger, sips?: SipsRunner, fileSystem?: ImageProcessingFs) {
        super(logger, TEST_PRIVATE_TEMPORARY_DIRECTORY, sips, fileSystem);
    }
}

class CapturingLogger implements Logger {
    readonly calls: { level: string; args: unknown[] }[] = [];

    #record(level: string, msg: string, args: unknown[]): void {
        this.calls.push({ level, args: [msg, ...args] });
    }

    trace(msg: string, ...args: unknown[]): void { this.#record("trace", msg, args); }
    debug(msg: string, ...args: unknown[]): void { this.#record("debug", msg, args); }
    info(msg: string, ...args: unknown[]): void { this.#record("info", msg, args); }
    warn(msg: string, ...args: unknown[]): void { this.#record("warn", msg, args); }
    error(msg: string, ...args: unknown[]): void { this.#record("error", msg, args); }
    fatal(msg: string, ...args: unknown[]): void { this.#record("fatal", msg, args); }
    child(_bindings: Record<string, unknown>): Logger { return this; }
}

function assertSafeImageLogs(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the hostile input must traverse a retained image-processing log");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive one reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const GIF_SIGNATURE = Buffer.from("GIF89a", "ascii");
const ATTACHMENT_CSP = "default-src 'none'; sandbox";

function assertPrivateAttachmentHeaders(response: {
    headers: Record<string, number | string | string[] | undefined>;
}): void {
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["content-security-policy"], ATTACHMENT_CSP);
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.equal(response.headers["cache-control"], "private, no-store");
}

function signedBytes(signature: Buffer, body: string): Buffer {
    return Buffer.concat([signature, Buffer.from(body)]);
}

/** A fake `sips` that reports dimensions and writes minimally signature-valid image output. */
const fakeSips: SipsRunner = async args => {
    if (args.includes("pixelWidth")) return "pixelWidth: 640\npixelHeight: 480\n";
    const outIdx = args.indexOf("--out");
    if (outIdx >= 0) {
        const outputPath = args[outIdx + 1]!;
        const format = args[args.indexOf("format") + 1] ?? path.extname(outputPath).slice(1);
        const signature = format === "jpeg" ? JPEG_SIGNATURE : format === "gif" ? GIF_SIGNATURE : PNG_SIGNATURE;
        fs.writeFileSync(outputPath, signedBytes(signature, "TRANSFORMED"));
    }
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

function seed(
    root: string,
    filePath: string,
    mimeType: string | null = "image/png",
    transferName: string | null = "pic.png",
    options: AttachmentStreamerOptions = {}
) {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)");
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)")
        .run("att-ok", filePath, mimeType, transferName);
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name) VALUES (?,?,?,?)")
        .run("att-escape", "/etc/passwd", "text/plain", "passwd"); // outside the root
    return new AttachmentStreamer(db, root, options);
}

function captureOpenedDescriptors(streamer: AttachmentStreamer): {
    streamer: AttachmentStreamer;
    descriptors: number[];
} {
    const descriptors: number[] = [];
    return {
        descriptors,
        streamer: {
            resolve: (guid: string) => streamer.resolve(guid),
            openForRead: (guid: string) => {
                const location = streamer.openForRead(guid);
                if (location) descriptors.push(location.fd);
                return location;
            }
        } as unknown as AttachmentStreamer
    };
}

async function assertDescriptorClosed(fd: number, branch: string): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (Date.now() <= deadline) {
        try {
            fs.fstatSync(fd);
        } catch (error) {
            if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EBADF") {
                return;
            }
            throw error;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`${branch} must close the attachment descriptor within 1000ms`);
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

test("download keeps older-schema behavior when Recently Deleted exists without attachment joins", async () => {
    const root = tmpRoot();
    const file = path.join(root, "older-schema.png");
    const bytes = signedBytes(PNG_SIGNATURE, "OLDER-SCHEMA");
    fs.writeFileSync(file, bytes);
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT
        );
        CREATE TABLE chat_recoverable_message_join(message_id INTEGER);`
    );
    db.prepare("INSERT INTO attachment VALUES (1, ?, ?, 'image/png', 'older-schema.png')").run(
        "older-schema",
        file
    );
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, root),
        auth: { password: "pw" }
    });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/older-schema/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.rawPayload, bytes);
    } finally {
        await app.close();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("openForRead returns one verified descriptor and its fstat size", () => {
    const root = tmpRoot();
    const file = path.join(root, "abc", "pic.png");
    const bytes = signedBytes(PNG_SIGNATURE, "DESCRIPTOR_BYTES");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    let fd: number | undefined;
    try {
        const location = seed(root, file).openForRead("att-ok");
        assert.ok(location);
        fd = location.fd;
        assert.equal(location.size, bytes.length);
        assert.deepEqual(fs.readFileSync(location.fd), bytes);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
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

test("HTTP open conceals multiply-linked attachments without reading the outside inode", async () => {
    const root = tmpRoot();
    const outsideRoot = tmpRoot();
    const outside = path.join(outsideRoot, "PRIVATE_HARDLINK_CANARY_8b13.png");
    const linked = path.join(root, "linked.png");
    const privateBytes = signedBytes(PNG_SIGNATURE, "PRIVATE_HARDLINK_BODY_CANARY_b37e");
    fs.writeFileSync(outside, privateBytes);
    fs.linkSync(outside, linked);
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, linked), auth: { password: "pw" } });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 404);
        assert.equal(response.body.includes("PRIVATE_HARDLINK_BODY_CANARY_b37e"), false);
        assert.deepEqual(fs.readFileSync(outside), privateBytes);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outsideRoot, { recursive: true, force: true });
    }
});

test(
    "HTTP open rejects a final-component FIFO race promptly with nonblocking no-follow flags",
    { skip: !fs.existsSync("/usr/bin/mkfifo") },
    async () => {
        const root = tmpRoot();
        const file = path.join(root, "raced.png");
        const displaced = path.join(root, "original.png");
        fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "ORIGINAL"));
        const canonicalFile = fs.realpathSync(file);
        let intercepted = false;
        let safeFlags = false;
        const streamer = seed(root, file, "image/png", "pic.png", {
            openFileForRead: (target, flags) => {
                if (!intercepted && path.resolve(target) === canonicalFile) {
                    intercepted = true;
                    safeFlags =
                        (flags & fs.constants.O_NONBLOCK) !== 0 &&
                        (process.platform === "darwin"
                            ? (flags & 0x20000000) !== 0 && (flags & fs.constants.O_NOFOLLOW) === 0
                            : (flags & fs.constants.O_NOFOLLOW) !== 0);
                    if (!safeFlags) throw new Error("test refused a potentially blocking FIFO open");
                    fs.renameSync(file, displaced);
                    execFileSync("/usr/bin/mkfifo", [file]);
                }
                return fs.openSync(target, flags);
            }
        });
        const app = Fastify();
        mountAttachmentRoutes(app, { streamer, auth: { password: "pw" } });
        const started = Date.now();
        try {
            const response = await app.inject({
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 404);
            assert.equal(intercepted, true, "the race must occur between lstat and open");
            assert.equal(safeFlags, true, "the raced FIFO open must be no-follow and nonblocking");
            assert.ok(Date.now() - started < 1_000, "the FIFO candidate must fail promptly");
        } finally {
            await app.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "Darwin HTTP open rejects an intermediate-directory symlink swap before outside bytes are read",
    { skip: process.platform !== "darwin" },
    async () => {
        const root = tmpRoot();
        const outsideRoot = tmpRoot();
        const directory = path.join(root, "nested");
        const displaced = path.join(root, "opened-directory");
        const file = path.join(directory, "pic.png");
        const outsideFile = path.join(outsideRoot, "pic.png");
        const outsideBytes = signedBytes(PNG_SIGNATURE, "PRIVATE_PARENT_SWAP_CANARY_ed47");
        fs.mkdirSync(directory);
        fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "ORIGINAL"));
        fs.writeFileSync(outsideFile, outsideBytes);
        const canonicalFile = fs.realpathSync(file);
        let intercepted = false;
        let sawNoFollowAny = false;
        const streamer = seed(root, file, "image/png", "pic.png", {
            openFileForRead: (target, flags) => {
                if (!intercepted && path.resolve(target) === canonicalFile) {
                    intercepted = true;
                    sawNoFollowAny = (flags & 0x20000000) !== 0;
                    fs.renameSync(directory, displaced);
                    fs.symlinkSync(outsideRoot, directory);
                }
                return fs.openSync(target, flags);
            }
        });
        const app = Fastify();
        mountAttachmentRoutes(app, { streamer, auth: { password: "pw" } });
        try {
            const response = await app.inject({
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: PASSWORD_HEADERS
            });
            assert.equal(intercepted, true);
            assert.equal(sawNoFollowAny, true, "Darwin must reject symlinks in every path component");
            assert.equal(response.statusCode, 404);
            assert.equal(response.body.includes("PRIVATE_PARENT_SWAP_CANARY_ed47"), false);
            assert.deepEqual(fs.readFileSync(outsideFile), outsideBytes);
        } finally {
            await app.close();
            fs.rmSync(root, { recursive: true, force: true });
            fs.rmSync(outsideRoot, { recursive: true, force: true });
        }
    }
);

test("the download route streams bytes with auth, 404 without (no oracle), 404 unknown", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const pngBytes = signedBytes(PNG_SIGNATURE, "PNGBYTES");
    fs.writeFileSync(file, pngBytes);
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw" } });
    try {
        // Unauthenticated now returns 404 (not 401) so the route is NOT a password oracle —
        // indistinguishable from a missing attachment (audit F8).
        const unauth = await app.inject({ method: "GET", url: "/api/v1/attachment/att-ok/download" });
        assert.equal(unauth.statusCode, 404);
        assertPrivateAttachmentHeaders(unauth);

        const ok = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(ok.statusCode, 200);
        assert.deepEqual(ok.rawPayload, pngBytes);
        assert.match(ok.headers["content-type"] as string, /image\/png/);
        assert.equal(ok.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(ok.headers["x-content-type-options"], "nosniff");
        assert.equal(ok.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(ok.headers["cache-control"], "private, no-store");
        assertPrivateAttachmentHeaders(ok);

        // A wrong password and an unknown guid are INDISTINGUISHABLE (both 404).
        const wrongPw = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: { authorization: "Bearer nope" }
        });
        assert.equal(wrongPw.statusCode, 404);
        assertPrivateAttachmentHeaders(wrongPw);
        const missing = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/nope/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(missing.statusCode, 404);
        assertPrivateAttachmentHeaders(missing);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("Recently Deleted attachment routes conceal deleted-only parents", async () => {
    const root = tmpRoot();
    const activeFile = path.join(root, "active.png");
    const deletedFile = path.join(root, "deleted.png");
    const activeBytes = signedBytes(PNG_SIGNATURE, "ACTIVE");
    fs.writeFileSync(activeFile, activeBytes);
    fs.writeFileSync(deletedFile, signedBytes(PNG_SIGNATURE, "DELETED"));

    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT
        );
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER);`
    );
    const insertAttachment = db.prepare(
        "INSERT INTO attachment(ROWID, guid, filename, mime_type, transfer_name) VALUES (?, ?, ?, ?, ?)"
    );
    insertAttachment.run(1, "active-attachment", activeFile, "image/png", "active.png");
    insertAttachment.run(2, "deleted-attachment", deletedFile, "image/png", "deleted.png");
    db.exec(
        `INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1, 1), (2, 2);
        INSERT INTO chat_recoverable_message_join(chat_id, message_id) VALUES (1, 2);`
    );

    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: new AttachmentStreamer(db, root),
        auth: { password: "pw" }
    });
    try {
        const active = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/active-attachment/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(active.statusCode, 200);
        assert.deepEqual(active.rawPayload, activeBytes);

        for (const endpoint of ["download", "metadata"] as const) {
            const deleted = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/deleted-attachment/${endpoint}`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(deleted.statusCode, 404);
            assertPrivateAttachmentHeaders(deleted);
        }
    } finally {
        await app.close();
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download keeps serving the opened inode after its pathname is replaced by an outside symlink", async () => {
    const root = tmpRoot();
    const outsideRoot = tmpRoot();
    const file = path.join(root, "pic.png");
    const displaced = path.join(root, "opened-original.png");
    const outside = path.join(outsideRoot, "PRIVATE_OUTSIDE_CANARY_652e.png");
    const originalBytes = signedBytes(PNG_SIGNATURE, "ORIGINAL_DESCRIPTOR_BODY_9d20");
    const outsideBytes = Buffer.from("<!doctype html>PRIVATE_OUTSIDE_BODY_CANARY_e498");
    fs.writeFileSync(file, originalBytes);
    fs.writeFileSync(outside, outsideBytes);
    const base = seed(root, file);
    let replaced = false;
    const streamer = {
        resolve: (guid: string) => base.resolve(guid),
        openForRead: (guid: string) => {
            const location = base.openForRead(guid);
            if (location && !replaced) {
                replaced = true;
                fs.renameSync(file, displaced);
                fs.symlinkSync(outside, file);
            }
            return location;
        }
    } as unknown as AttachmentStreamer;
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer, auth: { password: "pw" } });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(replaced, true);
        assert.deepEqual(response.rawPayload, originalBytes, "the response must consume the already-open descriptor");
        assert.match(response.headers["content-type"] as string, /image\/png/, "signature checking uses the fd too");
        assert.equal(response.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(response.body.includes("PRIVATE_OUTSIDE_BODY_CANARY_e498"), false);
        assert.deepEqual(fs.readFileSync(outside), outsideBytes, "the outside symlink target remains untouched");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outsideRoot, { recursive: true, force: true });
    }
});

test("a full download is capped at the size verified by fstat even if the opened inode grows", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const originalBytes = signedBytes(PNG_SIGNATURE, "ORIGINAL_SIZE");
    const growthCanary = "POST_OPEN_GROWTH_CANARY_1ce9";
    fs.writeFileSync(file, originalBytes);
    const base = seed(root, file);
    const streamer = {
        resolve: (guid: string) => base.resolve(guid),
        openForRead: (guid: string) => {
            const location = base.openForRead(guid);
            if (location) fs.appendFileSync(file, growthCanary);
            return location;
        }
    } as unknown as AttachmentStreamer;
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer, auth: { password: "pw" } });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-length"], String(originalBytes.length));
        assert.deepEqual(response.rawPayload, originalBytes);
        assert.equal(response.body.includes(growthCanary), false);
        assert.equal(fs.readFileSync(file).includes(growthCanary), true, "the canary really was appended after open");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("an empty full download closes its descriptor and returns an empty body", async () => {
    const root = tmpRoot();
    const file = path.join(root, "empty.bin");
    fs.writeFileSync(file, Buffer.alloc(0));
    const captured = captureOpenedDescriptors(seed(root, file, "application/octet-stream", "empty.bin"));
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: captured.streamer, auth: { password: "pw" } });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-length"], "0");
        assert.equal(response.rawPayload.length, 0);
        assert.equal(captured.descriptors.length, 1);
        await assertDescriptorClosed(captured.descriptors[0]!, "empty download");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("HEAD preserves download and metadata security policy without returning a body", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "PNGBYTES"));
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, fakeSips),
        auth: { password: "pw" }
    });
    try {
        for (const endpoint of ["download", "metadata"] as const) {
            const response = await app.inject({
                method: "HEAD",
                url: `/api/v1/attachment/att-ok/${endpoint}`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 200, endpoint);
            assert.equal(response.rawPayload.length, 0, `${endpoint} HEAD body must be empty`);
            assertPrivateAttachmentHeaders(response);
        }
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a transformed HEAD response explicitly closes both source and transformed descriptors", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "ORIGINAL"));
    const captured = captureOpenedDescriptors(seed(root, file));
    const processor = new ImageProcessor(silent, fakeSips);
    const transformedDescriptors: number[] = [];
    const trackingProcessor = {
        transform: async (...args: Parameters<ImageProcessor["transform"]>) => {
            const result = await processor.transform(...args);
            if (result) transformedDescriptors.push(result.fd);
            return result;
        },
        dimensions: (...args: Parameters<ImageProcessor["dimensions"]>) => processor.dimensions(...args)
    } as unknown as ImageProcessor;
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: captured.streamer,
        imageProcessor: trackingProcessor,
        auth: { password: "pw" }
    });
    try {
        const response = await app.inject({
            method: "HEAD",
            url: "/api/v1/attachment/att-ok/download?width=20&format=jpeg",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.rawPayload.length, 0);
        assert.match(response.headers["content-type"] as string, /image\/jpeg/);
        assertPrivateAttachmentHeaders(response);
        assert.equal(captured.descriptors.length, 1);
        assert.equal(transformedDescriptors.length, 1);
        await assertDescriptorClosed(captured.descriptors[0]!, "transformed HEAD source");
        await assertDescriptorClosed(transformedDescriptors[0]!, "transformed HEAD output");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a transformed content-policy failure closes its output before serving the opened original", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const originalBytes = signedBytes(PNG_SIGNATURE, "ORIGINAL");
    fs.writeFileSync(file, originalBytes);
    const captured = captureOpenedDescriptors(seed(root, file));
    const processor = new ImageProcessor(silent, fakeSips);
    const transformedDescriptors: number[] = [];
    const trackingProcessor = {
        transform: async (...args: Parameters<ImageProcessor["transform"]>) => {
            const result = await processor.transform(...args);
            if (result) transformedDescriptors.push(result.fd);
            return result;
        },
        dimensions: (...args: Parameters<ImageProcessor["dimensions"]>) => processor.dimensions(...args)
    } as unknown as ImageProcessor;
    const app = Fastify();
    app.addHook("preHandler", (_request, reply, done) => {
        const originalType = reply.type.bind(reply);
        let rejectTransformedPolicy = true;
        reply.type = ((contentType: string) => {
            if (rejectTransformedPolicy) {
                rejectTransformedPolicy = false;
                throw new Error("transformed content policy rejected");
            }
            return originalType(contentType);
        }) as typeof reply.type;
        done();
    });
    mountAttachmentRoutes(app, {
        streamer: captured.streamer,
        imageProcessor: trackingProcessor,
        auth: { password: "pw" }
    });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?width=20&format=jpeg",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.rawPayload, originalBytes);
        assert.equal(captured.descriptors.length, 1);
        assert.equal(transformedDescriptors.length, 1);
        await assertDescriptorClosed(captured.descriptors[0]!, "transform policy fallback source");
        await assertDescriptorClosed(transformedDescriptors[0]!, "transform policy fallback output");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("private no-store attachment responses deliberately do not emit validators or a 304", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const bytes = signedBytes(PNG_SIGNATURE, "PNGBYTES");
    fs.writeFileSync(file, bytes);
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw" } });
    try {
        for (const endpoint of ["download", "metadata"] as const) {
            const response = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/att-ok/${endpoint}`,
                headers: { ...PASSWORD_HEADERS, "if-none-match": '"client-supplied-validator"' }
            });
            assert.equal(response.statusCode, 200, `${endpoint} must return a fresh private response`);
            assert.equal(response.headers["etag"], undefined, endpoint);
            assert.equal(response.headers["last-modified"], undefined, endpoint);
            assertPrivateAttachmentHeaders(response);
        }
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("metadata concealed-auth, missing, and rate-limit exits retain private security headers", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "PNGBYTES"));
    const ordinary = Fastify();
    const limited = Fastify();
    mountAttachmentRoutes(ordinary, { streamer: seed(root, file), auth: { password: "pw" } });
    mountAttachmentRoutes(limited, {
        streamer: seed(root, file),
        auth: { password: "pw", rateLimiter: new RateLimiter(1, 60_000) }
    });
    try {
        for (const request of [
            { url: "/api/v1/attachment/att-ok/metadata" },
            { url: "/api/v1/attachment/att-ok/metadata", headers: { authorization: "Bearer wrong" } },
            { url: "/api/v1/attachment/missing/metadata", headers: PASSWORD_HEADERS }
        ]) {
            const response = await ordinary.inject({ method: "GET", ...request });
            assert.equal(response.statusCode, 404, request.url);
            assertPrivateAttachmentHeaders(response);
        }

        const first = await limited.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/metadata",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(first.statusCode, 404);
        assertPrivateAttachmentHeaders(first);
        const locked = await limited.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/metadata",
            headers: PASSWORD_HEADERS
        });
        assert.equal(locked.statusCode, 403);
        assertPrivateAttachmentHeaders(locked);
    } finally {
        await Promise.all([ordinary.close(), limited.close()]);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("unexpected download and metadata failures retain private security headers", async () => {
    const app = Fastify();
    const streamer = {
        openForRead: () => {
            throw new Error("attachment source unavailable");
        }
    } as unknown as AttachmentStreamer;
    mountAttachmentRoutes(app, { streamer, auth: { password: "pw" } });
    try {
        for (const endpoint of ["download", "metadata"] as const) {
            const response = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/att-ok/${endpoint}`,
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 500, endpoint);
            assertPrivateAttachmentHeaders(response);
        }
    } finally {
        await app.close();
    }
});

test("active and unknown attachment MIME types are forced to opaque, sanitized downloads", async () => {
    const blockedMimeTypes: Array<string | null> = [
        "text/html",
        "image/svg+xml",
        "application/xml",
        "text/javascript",
        "application/javascript",
        "application/pdf",
        "application/x-sender-chosen",
        "not a mime",
        null
    ];

    for (const mimeType of blockedMimeTypes) {
        const label = mimeType ?? "missing MIME";
        const root = tmpRoot();
        const file = path.join(root, "payload.bin");
        fs.writeFileSync(file, "<script>globalThis.pwned = true</script>");
        const transferName = '../../report"\r\nX-Evil: yes.bin';
        const app = Fastify();
        mountAttachmentRoutes(app, {
            streamer: seed(root, file, mimeType, transferName),
            auth: { password: "pw" }
        });
        try {
            const response = await app.inject({
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 200, label);
            assert.equal(response.body, "<script>globalThis.pwned = true</script>", label);
            assert.equal(response.headers["content-type"], "application/octet-stream", label);
            assert.equal(
                response.headers["content-disposition"],
                `attachment; filename="${encodeURIComponent(transferName)}"`,
                label
            );
            assert.equal(response.headers["x-content-type-options"], "nosniff", label);
            assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox", label);
            assert.equal(response.headers["cache-control"], "private, no-store", label);
            assert.equal(response.headers["x-evil"], undefined, "encoded filename cannot inject a header");
        } finally {
            await app.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
});

test("image MIME confusion is downloaded when the bytes do not have the claimed signature", async () => {
    const root = tmpRoot();
    const file = path.join(root, "claimed.png");
    fs.writeFileSync(file, "<!doctype html><script>globalThis.pwned = true</script>");
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file, "image/png", "claimed.png"),
        auth: { password: "pw" }
    });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "application/octet-stream");
        assert.equal(response.headers["content-disposition"], 'attachment; filename="claimed.png"');
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(response.headers["cache-control"], "private, no-store");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download honors an HTTP Range request with a 206 partial response", async () => {
    const root = tmpRoot();
    const file = path.join(root, "vid.bin");
    const rangeBytes = signedBytes(PNG_SIGNATURE, "0123456789");
    fs.writeFileSync(file, rangeBytes);
    const app = Fastify();
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw" } });
    try {
        // Full request advertises range support.
        const full = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(full.statusCode, 200);
        assert.equal(full.headers["accept-ranges"], "bytes");
        assert.equal(full.headers["content-length"], String(rangeBytes.length));
        assert.match(full.headers["content-type"] as string, /image\/png/);
        assert.equal(full.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(full.headers["x-content-type-options"], "nosniff");
        assert.equal(full.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(full.headers["cache-control"], "private, no-store");

        // Skip the eight-byte PNG signature: bytes=10-13 → inclusive "2345".
        const mid = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: { ...PASSWORD_HEADERS, range: "bytes=10-13" }
        });
        assert.equal(mid.statusCode, 206);
        assert.equal(mid.headers["content-range"], `bytes 10-13/${rangeBytes.length}`);
        assert.equal(mid.headers["content-length"], "4");
        assert.equal(mid.body, "2345");
        assert.match(mid.headers["content-type"] as string, /image\/png/);
        assert.equal(mid.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(mid.headers["x-content-type-options"], "nosniff");
        assert.equal(mid.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(mid.headers["cache-control"], "private, no-store");

        // Suffix bytes=-3 → last 3 bytes "789".
        const suffix = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: { ...PASSWORD_HEADERS, range: "bytes=-3" }
        });
        assert.equal(suffix.statusCode, 206);
        assert.equal(suffix.headers["content-range"], `bytes ${rangeBytes.length - 3}-${rangeBytes.length - 1}/${rangeBytes.length}`);
        assert.equal(suffix.body, "789");

        // Unsatisfiable range → 416 with the valid extent.
        const bad = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: { ...PASSWORD_HEADERS, range: "bytes=50-60" }
        });
        assert.equal(bad.statusCode, 416);
        assert.equal(bad.headers["content-range"], `bytes */${rangeBytes.length}`);
        assertPrivateAttachmentHeaders(bad);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= transcodes/resizes an image via sips and streams the result", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "ORIGINALPNG"));
    const transformedPaths: string[] = [];
    const trackingSips: SipsRunner = async args => {
        const outputIndex = args.indexOf("--out");
        if (outputIndex >= 0) {
            const outputPath = args[outputIndex + 1]!;
            transformedPaths.push(outputPath);
            assert.equal(
                fs.statSync(path.dirname(outputPath)).mode & 0o777,
                0o700,
                "the transform directory is private before sips writes into it"
            );
        }
        return fakeSips(args);
    };
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, trackingSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?width=100&format=jpeg",
            headers: PASSWORD_HEADERS
        });
        assert.equal(r.statusCode, 200);
        assert.equal(r.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "TRANSFORMED", "served the sips output, not the original");
        assert.match(r.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(r.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(r.headers["cache-control"], "private, no-store");

        // Resize WITHOUT a format keeps the ORIGINAL mime (att-ok is image/png) — not a
        // re-guessed "jpg" -> application/octet-stream (regression guard for the review finding).
        const noFormat = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?width=100",
            headers: PASSWORD_HEADERS
        });
        assert.equal(noFormat.statusCode, 200);
        assert.equal(noFormat.rawPayload.subarray(PNG_SIGNATURE.length).toString(), "TRANSFORMED");
        assert.match(noFormat.headers["content-type"] as string, /image\/png/);
        assert.equal(transformedPaths.length, 2);
        for (const transformedPath of transformedPaths) {
            assert.equal(fs.existsSync(transformedPath), false, "the transformed filename is gone after streaming");
            assert.equal(fs.existsSync(path.dirname(transformedPath)), false, "the empty temp directory is gone too");
        }
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= falls back to the ORIGINAL untouched bytes when sips fails", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const originalBytes = signedBytes(PNG_SIGNATURE, "ORIGINALPNG");
    fs.writeFileSync(file, originalBytes);
    const app = Fastify();
    // failingSips throws on the transform (--out) call, so transform() degrades to null and the
    // route must serve the original bytes with the original mime — not TRANSFORMED, not a 500.
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, failingSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download?width=100&format=jpeg",
            headers: PASSWORD_HEADERS
        });
        assert.equal(r.statusCode, 200);
        assert.deepEqual(r.rawPayload, originalBytes, "sips failure degrades to the original bytes, not the transform");
        assert.match(r.headers["content-type"] as string, /image\/png/, "original mime preserved on fallback");
        assert.equal(r.headers["content-disposition"], 'inline; filename="pic.png"');
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["content-security-policy"], "default-src 'none'; sandbox");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("every download and metadata response branch releases its opened attachment descriptor", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const originalBytes = signedBytes(PNG_SIGNATURE, "0123456789");
    fs.writeFileSync(file, originalBytes);
    const captured = captureOpenedDescriptors(seed(root, file));
    const selectiveSips: SipsRunner = async args => {
        if (args.includes("--out") && args.includes("gif")) throw new Error("expected transform failure");
        return fakeSips(args);
    };
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: captured.streamer,
        imageProcessor: new ImageProcessor(silent, selectiveSips),
        auth: { password: "pw" }
    });

    const injectAndAssertClosed = async (
        branch: string,
        options: InjectOptions,
        expectedStatus: number
    ) => {
        const before = captured.descriptors.length;
        const response = await app.inject(options);
        assert.equal(response.statusCode, expectedStatus, branch);
        assert.equal(captured.descriptors.length, before + 1, `${branch} must open exactly one descriptor`);
        await assertDescriptorClosed(captured.descriptors[before]!, branch);
        return response;
    };

    try {
        await injectAndAssertClosed(
            "full stream",
            { method: "GET", url: "/api/v1/attachment/att-ok/download", headers: PASSWORD_HEADERS },
            200
        );
        await injectAndAssertClosed(
            "range stream",
            {
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: { ...PASSWORD_HEADERS, range: "bytes=8-10" }
            },
            206
        );
        await injectAndAssertClosed(
            "HEAD",
            { method: "HEAD", url: "/api/v1/attachment/att-ok/download", headers: PASSWORD_HEADERS },
            200
        );
        await injectAndAssertClosed(
            "unsatisfiable range",
            {
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: { ...PASSWORD_HEADERS, range: "bytes=500-600" }
            },
            416
        );
        await injectAndAssertClosed(
            "metadata",
            { method: "GET", url: "/api/v1/attachment/att-ok/metadata", headers: PASSWORD_HEADERS },
            200
        );
        await injectAndAssertClosed(
            "metadata HEAD",
            { method: "HEAD", url: "/api/v1/attachment/att-ok/metadata", headers: PASSWORD_HEADERS },
            200
        );
        const transformed = await injectAndAssertClosed(
            "transform success",
            {
                method: "GET",
                url: "/api/v1/attachment/att-ok/download?width=20&format=jpeg",
                headers: PASSWORD_HEADERS
            },
            200
        );
        assert.equal(transformed.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "TRANSFORMED");
        const fallback = await injectAndAssertClosed(
            "transform fallback",
            {
                method: "GET",
                url: "/api/v1/attachment/att-ok/download?width=20&format=gif",
                headers: PASSWORD_HEADERS
            },
            200
        );
        assert.deepEqual(fallback.rawPayload, originalBytes);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a pre-stream content-policy throw closes the opened attachment descriptor", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "ORIGINAL"));
    const captured = captureOpenedDescriptors(seed(root, file));
    const app = Fastify();
    app.addHook("preHandler", (_request, reply, done) => {
        const originalType = reply.type.bind(reply);
        let rejectFirstPolicyType = true;
        reply.type = ((contentType: string) => {
            if (rejectFirstPolicyType) {
                rejectFirstPolicyType = false;
                throw new Error("content policy rejected");
            }
            return originalType(contentType);
        }) as typeof reply.type;
        done();
    });
    mountAttachmentRoutes(app, { streamer: captured.streamer, auth: { password: "pw" } });
    try {
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 500);
        assert.equal(captured.descriptors.length, 1);
        await assertDescriptorClosed(captured.descriptors[0]!, "content-policy error");
        assertPrivateAttachmentHeaders(response);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("download with ?width= against a NON-image ignores the transform and forces a download", async () => {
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
        const r = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-txt/download?width=100&format=jpeg",
            headers: PASSWORD_HEADERS
        });
        assert.equal(r.statusCode, 200);
        assert.equal(r.body, "PLAINTEXT", "non-image ignores the transform param and streams raw bytes");
        assert.equal(r.headers["content-type"], "application/octet-stream", "untrusted MIME is not rendered inline");
        assert.equal(r.headers["content-disposition"], 'attachment; filename="notes.txt"');
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["content-security-policy"], "default-src 'none'; sandbox");
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("ImageProcessor passes fixed native-child execution limits and sandbox paths through its runner seam", async () => {
    const source = path.join(os.tmpdir(), `bbd-img-options-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(source, signedBytes(PNG_SIGNATURE, "SOURCE"));
    const observedOptions: unknown[] = [];
    const runner: SipsRunner = async (args, options) => {
        observedOptions.push(options);
        return fakeSips(args);
    };

    try {
        const processor = new ImageProcessor(silent, runner);
        assert.deepEqual(await processor.dimensions(source), { width: 640, height: 480 });
        const transformed = await processor.transform(source, { width: 50 }, "image/png");
        assert.ok(transformed);
        for await (const _chunk of transformed.stream) {
            // Drain the verified output so its descriptor closes before fixture cleanup.
        }

        // The sandbox needs the one input file, and for a transform the one private output folder.
        // Reading the output's size back may read only that output.
        const outputDirectory = (observedOptions[1] as { outputDirectory?: unknown } | undefined)?.outputDirectory;
        assert.equal(typeof outputDirectory, "string");
        assert.equal(path.dirname(outputDirectory as string), fs.realpathSync(TEST_PRIVATE_TEMPORARY_DIRECTORY));
        assert.match(path.basename(outputDirectory as string), /^gator-img-/);
        assert.deepEqual(observedOptions, [
            {
                timeout: 30_000,
                killSignal: "SIGKILL",
                shell: false,
                maxBuffer: 8 * 1024 * 1024,
                inputPath: source
            },
            {
                timeout: 30_000,
                killSignal: "SIGKILL",
                shell: false,
                maxBuffer: 8 * 1024 * 1024,
                inputPath: source,
                outputDirectory
            },
            {
                timeout: 30_000,
                killSignal: "SIGKILL",
                shell: false,
                maxBuffer: 8 * 1024 * 1024,
                inputPath: path.join(outputDirectory as string, "out.png")
            }
        ]);
    } finally {
        fs.rmSync(source, { force: true });
    }
});

test("ImageProcessor shares a six-operation fail-fast lease and recovers every settled slot", async () => {
    const privatePath = "/private/IMAGE_CAP_PATH_CANARY_4a75/photo.heic";
    const privateFailure = "IMAGE_CAP_FAILURE_CANARY_9d20 token=secret";
    const logger = new CapturingLogger();
    const held: {
        resolve(value: string): void;
        reject(error: Error): void;
    }[] = [];
    let holdCalls = true;
    let runnerCalls = 0;
    const runner: SipsRunner = _args => {
        runnerCalls++;
        if (!holdCalls) return Promise.resolve("pixelWidth: 320\npixelHeight: 200\n");
        return new Promise<string>((resolve, reject) => {
            held.push({ resolve, reject });
        });
    };
    let mkdtempCalls = 0;
    const fileSystem: ImageProcessingFs = {
        mkdtemp: async () => {
            mkdtempCalls++;
            throw Object.assign(new Error(privateFailure), { code: "EACCES" });
        },
        rm: async () => {},
        rmdir: async () => {}
    };
    const processor = new ImageProcessor(logger, runner, fileSystem);

    const active = Array.from({ length: 6 }, () => processor.dimensions(privatePath));
    assert.equal(held.length, 6, "all six leases are acquired synchronously before the runner yields");

    const overloaded = await processor.transform(
        privatePath,
        { width: 100, format: "jpeg" },
        "image/heic"
    );
    const firstHeld = held.splice(0);
    holdCalls = false;
    firstHeld.forEach((call, index) => {
        if (index % 2 === 0) call.resolve("pixelWidth: 640\npixelHeight: 480\n");
        else call.reject(Object.assign(new Error(privateFailure), { code: "EIO" }));
    });
    const settled = await Promise.all(active);

    holdCalls = true;
    const secondActive = Array.from({ length: 6 }, () => processor.dimensions(privatePath));
    assert.equal(held.length, 6, "every settled lease is available to a full second batch");
    const secondOverload = await processor.transform(
        privatePath,
        { width: 100, format: "jpeg" },
        "image/heic"
    );
    const secondHeld = held.splice(0);
    holdCalls = false;
    secondHeld.forEach(call => call.resolve("pixelWidth: 800\npixelHeight: 600\n"));
    const secondSettled = await Promise.all(secondActive);
    const recovered = await processor.dimensions("/private/IMAGE_CAP_RECOVERY_CANARY_33b6.png");

    assert.equal(overloaded, null, "overload preserves the existing original-file fallback");
    assert.equal(secondOverload, null, "the full second batch still enforces the same cap");
    assert.equal(mkdtempCalls, 0, "an overloaded transform is rejected before creating a temp directory");
    assert.equal(runnerCalls, 13, "neither overloaded transform invokes the runner and every freed slot is reused");
    assert.deepEqual(settled, [
        { width: 640, height: 480 },
        null,
        { width: 640, height: 480 },
        null,
        { width: 640, height: 480 },
        null
    ]);
    assert.deepEqual(
        secondSettled,
        Array.from({ length: 6 }, () => ({ width: 800, height: 600 }))
    );
    assert.deepEqual(recovered, { width: 320, height: 200 });
    const logs = assertSafeImageLogs(logger, [privatePath, privateFailure, "IMAGE_CAP_RECOVERY_CANARY_33b6"]);
    assert.equal(
        logs.split("\n").filter(line => line.includes("code=EBUSY")).length,
        2,
        "only the two rejected operations report overload"
    );
    assert.match(logs, /image processing unavailable; operation=transform result=fallback; code=EBUSY/);
});

test("ImageProcessor dimensions failure returns null without logging attachment or sips error content", async () => {
    const privatePath = "/private/ATTACHMENT_PATH_CANARY_521e/private-message.heic";
    const privateMessage = "MESSAGE_LIKE_CANARY_42df";
    const privateUrl = "https://images.invalid/URL_CANARY_d883?credential=secret";
    const privateToken = "TOKEN_CANARY_b07a";
    const error = Object.assign(new Error(`${privateMessage} ${privateUrl} token=${privateToken}`), {
        code: "EACCES",
        stdout: `command output ${privateMessage}`,
        stderr: `sips stderr ${privateUrl}`
    });
    const calls: string[][] = [];
    const sips: SipsRunner = async args => {
        calls.push([...args]);
        throw error;
    };
    const logger = new CapturingLogger();

    const result = await new ImageProcessor(logger, sips).dimensions(privatePath);

    assert.equal(result, null, "dimension probing remains best-effort");
    assert.deepEqual(calls, [["-g", "pixelWidth", "-g", "pixelHeight", privatePath]]);
    const logs = assertSafeImageLogs(logger, [
        privatePath,
        privateMessage,
        privateUrl,
        privateToken,
        error.message,
        error.stdout,
        error.stderr
    ]);
    assert.equal(logger.calls.length, 1);
    assert.equal(logger.calls[0]!.level, "debug");
    assert.equal(logs, "image processing unavailable; operation=dimensions result=fallback; code=EACCES");
});

test("ImageProcessor temp-directory failure returns null without invoking sips or leaking the filesystem error", async () => {
    const privatePath = "/private/ATTACHMENT_TEMP_PATH_CANARY_674a/private-message.png";
    const privateMessage = "TEMP_MESSAGE_LIKE_CANARY_99b1";
    const privateUrl = "https://temp.invalid/URL_CANARY_851d?token=secret";
    const privateToken = "TEMP_TOKEN_CANARY_746e";
    const error = Object.assign(new Error(`${privateMessage} ${privateUrl} ${privateToken}`), {
        code: "ENOSPC",
        path: privatePath
    });
    const prefixes: string[] = [];
    let cleanupCalls = 0;
    const fileSystem: ImageProcessingFs = {
        mkdtemp: async prefix => {
            prefixes.push(prefix);
            throw error;
        },
        rm: async () => {
            cleanupCalls++;
        },
        rmdir: async () => {
            cleanupCalls++;
        }
    };
    let sipsCalled = false;
    const sips: SipsRunner = async () => {
        sipsCalled = true;
        throw new Error("sips must not run after mkdtemp fails");
    };
    const logger = new CapturingLogger();

    const result = await new ImageProcessor(logger, sips, fileSystem).transform(
        privatePath,
        { width: 200, format: "jpeg" },
        `image/private-${privateToken}`
    );

    assert.equal(result, null, "temp-directory failure still falls back to the original attachment");
    assert.equal(prefixes.length, 1, "the injected temp-directory seam is exercised");
    assert.match(prefixes[0]!, /gator-img-$/);
    assert.equal(sipsCalled, false);
    assert.equal(cleanupCalls, 0, "there is no created directory to clean up");
    const logs = assertSafeImageLogs(logger, [privatePath, privateMessage, privateUrl, privateToken, error.message]);
    assert.equal(logger.calls.length, 1);
    assert.equal(logger.calls[0]!.level, "debug");
    assert.equal(logs, "image processing unavailable; operation=temp-directory result=fallback; code=ENOSPC");
});

test("ImageProcessor transform failure cleans up and logs only fixed operation plus safe error metadata", async () => {
    const privatePath = "/private/ATTACHMENT_TRANSFORM_PATH_CANARY_20ce/private-message.heic";
    const privateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "TEMP_DIR_CANARY_ed90-")));
    const privateMessage = "TRANSFORM_MESSAGE_LIKE_CANARY_d286";
    const privateUrl = "https://sips.invalid/URL_CANARY_70be?credential=secret";
    const privateToken = "TRANSFORM_TOKEN_CANARY_60a5";
    const sipsCalls: string[][] = [];
    const cleanupCalls: { target: string; recursive: boolean; force: boolean }[] = [];
    let thrownError: (Error & { code: string; stdout: string; stderr: string }) | undefined;
    const fileSystem: ImageProcessingFs = {
        mkdtemp: async () => privateDir,
        rm: async (target, options) => {
            cleanupCalls.push({ target, ...options });
            await fs.promises.rm(target, options);
        },
        rmdir: target => fs.promises.rmdir(target)
    };
    const sips: SipsRunner = async args => {
        sipsCalls.push([...args]);
        thrownError = Object.assign(
            new Error(`${privateMessage} ${privateUrl} token=${privateToken} command=${args.join(" ")}`),
            {
                code: "EIO",
                stdout: `private command output ${privateMessage}`,
                stderr: `private stderr ${privateUrl}`
            }
        );
        throw thrownError;
    };
    const logger = new CapturingLogger();

    try {
        const result = await new ImageProcessor(logger, sips, fileSystem).transform(
            privatePath,
            { width: 320, format: "jpeg", quality: 73 },
            `image/private-${privateToken}`
        );

        assert.equal(result, null, "sips failure still falls back to the original attachment");
        assert.equal(sipsCalls.length, 1);
        assert.ok(sipsCalls[0]!.includes(privatePath), "the private source path reaches the injected runner");
        assert.ok(sipsCalls[0]!.includes(path.join(privateDir, "out.jpeg")), "the private temp path reaches the runner");
        assert.deepEqual(cleanupCalls, [{ target: privateDir, recursive: true, force: true }]);
        assert.equal(fs.existsSync(privateDir), false, "the test exercises real deletion, not only a mock call");
        assert.ok(thrownError);
        const logs = assertSafeImageLogs(logger, [
            privatePath,
            privateDir,
            privateMessage,
            privateUrl,
            privateToken,
            thrownError.message,
            thrownError.stdout,
            thrownError.stderr
        ]);
        assert.equal(logger.calls.length, 1);
        assert.equal(logger.calls[0]!.level, "debug");
        assert.equal(logs, "image processing unavailable; operation=transform result=fallback; code=EIO");
    } finally {
        fs.rmSync(privateDir, { recursive: true, force: true });
    }
});

test("ImageProcessor.transform returns a verified open stream after removing every temp pathname", async () => {
    const src = path.join(os.tmpdir(), `bbd-src-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(src, signedBytes(PNG_SIGNATURE, "SOURCE"));
    let outputPath: string | undefined;
    let directoryMode: number | undefined;
    const trackingSips: SipsRunner = async args => {
        const outputIndex = args.indexOf("--out");
        if (outputIndex >= 0) {
            outputPath = args[outputIndex + 1]!;
            directoryMode = fs.statSync(path.dirname(outputPath)).mode & 0o777;
        }
        return fakeSips(args);
    };
    try {
        const r = await new ImageProcessor(silent, trackingSips).transform(src, { width: 50 }, "image/png");
        assert.ok(r);
        assert.equal(r!.mimeType, "image/png", "no ?format -> keep the original mime (not octet-stream)");
        assert.ok(outputPath);
        assert.equal(directoryMode, 0o700, "private transformed bytes use an owner-only directory");
        assert.equal(fs.fstatSync(r!.fd).mode & 0o777, 0o600, "the verified stream descriptor is owner-only");
        assert.equal(fs.existsSync(outputPath!), false, "the output name is removed before the stream is returned");
        assert.equal(fs.existsSync(path.dirname(outputPath!)), false, "the empty temp directory is removed too");

        const chunks: Buffer[] = [];
        for await (const chunk of r!.stream) chunks.push(Buffer.from(chunk));
        assert.deepEqual(Buffer.concat(chunks), signedBytes(PNG_SIGNATURE, "TRANSFORMED"));
        assert.equal(r!.stream.closed, true, "consuming the stream closes its verified descriptor");
        assert.throws(() => fs.fstatSync(r!.fd), { code: "EBADF" });
    } finally {
        fs.rmSync(src, { force: true });
    }
});

test("ImageProcessor falls back when sips cannot read back the size of its own output", async () => {
    // Like the empty JPEG sandboxed sips wrote for HEIC before it could open IOSurface: the
    // conversion exits 0, but reading the output's size back prints <nil> (as real sips does).
    const source = path.join(os.tmpdir(), `bbd-img-source-${process.pid}-${Date.now()}.heic`);
    fs.writeFileSync(source, "SOURCE");
    let producedDirectory: string | undefined;
    const sips: SipsRunner = async args => {
        if (args[0] === "-g") return `${args[4]}\n  pixelWidth: <nil>\n  pixelHeight: <nil>\n`;
        const outputPath = args[args.indexOf("--out") + 1]!;
        producedDirectory = path.dirname(outputPath);
        fs.writeFileSync(outputPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return "";
    };
    const logger = new CapturingLogger();

    try {
        const result = await new ImageProcessor(logger, sips).transform(source, { format: "jpeg" }, "image/heic");

        assert.equal(result, null, "an output with no readable picture is never served");
        assert.ok(producedDirectory);
        assert.equal(fs.existsSync(producedDirectory!), false, "the rejected temp directory is removed");
        assert.equal(
            assertSafeImageLogs(logger, [source, producedDirectory!]),
            "image processing unavailable; operation=transform result=fallback; code=EINVAL"
        );
    } finally {
        fs.rmSync(source, { force: true });
        if (producedDirectory) fs.rmSync(producedDirectory, { recursive: true, force: true });
    }
});

test("ImageProcessor rejects a symlink transform output without touching its target", async () => {
    const source = path.join(os.tmpdir(), `bbd-img-source-${process.pid}-${Date.now()}.png`);
    const external = path.join(os.tmpdir(), `bbd-img-symlink-${process.pid}-${Date.now()}.png`);
    let producedDirectory: string | undefined;
    fs.writeFileSync(source, signedBytes(PNG_SIGNATURE, "SOURCE"));
    fs.writeFileSync(external, signedBytes(PNG_SIGNATURE, "PRIVATE_SYMLINK_TARGET"), { mode: 0o600 });
    const linkedSips: SipsRunner = async args => {
        const outputPath = args[args.indexOf("--out") + 1]!;
        producedDirectory = path.dirname(outputPath);
        fs.symlinkSync(external, outputPath);
        return "";
    };

    try {
        const result = await new ImageProcessor(silent, linkedSips).transform(source, { width: 50 }, "image/png");

        assert.equal(result, null, "a symlink output must never be streamed");
        assert.ok(producedDirectory);
        assert.equal(fs.existsSync(producedDirectory!), false, "the rejected temp directory is removed");
        assert.deepEqual(fs.readFileSync(external), signedBytes(PNG_SIGNATURE, "PRIVATE_SYMLINK_TARGET"));
    } finally {
        fs.rmSync(source, { force: true });
        fs.rmSync(external, { force: true });
        if (producedDirectory) fs.rmSync(producedDirectory, { recursive: true, force: true });
    }
});

test("ImageProcessor rejects and removes a multiply-linked transform output", async () => {
    const source = path.join(os.tmpdir(), `bbd-img-source-${process.pid}-${Date.now()}.png`);
    const external = path.join(os.tmpdir(), `bbd-img-hardlink-${process.pid}-${Date.now()}.png`);
    let producedDirectory: string | undefined;
    fs.writeFileSync(source, signedBytes(PNG_SIGNATURE, "SOURCE"));
    fs.writeFileSync(external, signedBytes(PNG_SIGNATURE, "PRIVATE_TRANSFORM_CANARY"), { mode: 0o644 });
    const linkedSips: SipsRunner = async args => {
        const outputPath = args[args.indexOf("--out") + 1]!;
        producedDirectory = path.dirname(outputPath);
        fs.linkSync(external, outputPath);
        return "";
    };

    try {
        const result = await new ImageProcessor(silent, linkedSips).transform(source, { width: 50 }, "image/png");

        assert.equal(result, null, "an output with another pathname must never be streamed");
        assert.ok(producedDirectory);
        assert.equal(fs.existsSync(producedDirectory!), false, "the rejected private transform is removed");
        assert.equal(fs.readFileSync(external).includes("PRIVATE_TRANSFORM_CANARY"), true);
        assert.equal(fs.statSync(external).nlink, 1, "cleanup removes only the temporary hardlink");
    } finally {
        fs.rmSync(source, { force: true });
        fs.rmSync(external, { force: true });
        if (producedDirectory) fs.rmSync(producedDirectory, { recursive: true, force: true });
    }
});

test("ImageProcessor closes and unlinks a verified output when empty-directory cleanup is denied", async () => {
    const source = path.join(os.tmpdir(), `bbd-img-source-${process.pid}-${Date.now()}.png`);
    const cleanupError = Object.assign(new Error("CLEANUP_MESSAGE_CANARY_7a72"), { code: "EACCES" });
    let producedDirectory: string | undefined;
    let producedPath: string | undefined;
    fs.writeFileSync(source, signedBytes(PNG_SIGNATURE, "SOURCE"));
    const sips: SipsRunner = async args => {
        if (args[0] === "-g") return "pixelWidth: 640\npixelHeight: 480\n";
        producedPath = args[args.indexOf("--out") + 1]!;
        producedDirectory = path.dirname(producedPath);
        fs.writeFileSync(producedPath, signedBytes(PNG_SIGNATURE, "PRIVATE_DENIAL_CANARY_8da9"));
        return "";
    };
    const fileSystem: ImageProcessingFs = {
        mkdtemp: async prefix => fs.promises.mkdtemp(prefix),
        rm: async () => {
            throw cleanupError;
        },
        rmdir: async () => {
            throw cleanupError;
        }
    };
    const logger = new CapturingLogger();

    try {
        const result = await new ImageProcessor(logger, sips, fileSystem).transform(
            source,
            { width: 50 },
            "image/png"
        );

        assert.equal(result, null, "cleanup denial must fall back instead of exposing the open stream");
        assert.ok(producedDirectory);
        assert.ok(producedPath);
        assert.equal(fs.existsSync(producedPath!), false, "the private output is unlinked before rmdir is attempted");
        assert.equal(fs.existsSync(producedDirectory!), true, "only an empty owner-only directory remains");
        assert.deepEqual(fs.readdirSync(producedDirectory!), []);
        const logs = assertSafeImageLogs(logger, [
            source,
            producedDirectory!,
            producedPath!,
            cleanupError.message,
            "PRIVATE_DENIAL_CANARY_8da9"
        ]);
        assert.equal(
            logs,
            [
                "image processing unavailable; operation=transform result=fallback; code=EACCES",
                "image processing cleanup incomplete; operation=cleanup result=retained; code=EACCES"
            ].join("\n")
        );
    } finally {
        fs.rmSync(source, { force: true });
        if (producedDirectory) fs.rmSync(producedDirectory, { recursive: true, force: true });
    }
});

test("metadata returns byte size + pixel dimensions for an image", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    const pngBytes = signedBytes(PNG_SIGNATURE, "PNGBYTES");
    fs.writeFileSync(file, pngBytes);
    const app = Fastify();
    mountAttachmentRoutes(app, {
        streamer: seed(root, file),
        imageProcessor: new ImageProcessor(silent, fakeSips),
        auth: { password: "pw" }
    });
    try {
        const r = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/metadata",
            headers: PASSWORD_HEADERS
        });
        assert.equal(r.statusCode, 200);
        const body = JSON.parse(r.body) as { data: { size: number; width: number; height: number; mimeType: string } };
        assert.equal(body.data.size, pngBytes.length);
        assert.equal(body.data.width, 640);
        assert.equal(body.data.height, 480);
        assert.equal(body.data.mimeType, "image/png");
        assertPrivateAttachmentHeaders(r);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the download route locks out after repeated bad passwords (audit F8)", async () => {
    const root = tmpRoot();
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, signedBytes(PNG_SIGNATURE, "PNGBYTES"));
    const app = Fastify();
    const rateLimiter = new RateLimiter(3, 60_000);
    mountAttachmentRoutes(app, { streamer: seed(root, file), auth: { password: "pw", rateLimiter } });
    try {
        // Three bad attempts (404), then the key is locked → 403 even with the right password.
        for (let i = 0; i < 3; i++) {
            const r = await app.inject({
                method: "GET",
                url: "/api/v1/attachment/att-ok/download",
                headers: { authorization: "Bearer bad" }
            });
            assert.equal(r.statusCode, 404);
        }
        const locked = await app.inject({
            method: "GET",
            url: "/api/v1/attachment/att-ok/download",
            headers: PASSWORD_HEADERS
        });
        assert.equal(locked.statusCode, 403, "locked out after too many failures");
        assertPrivateAttachmentHeaders(locked);
    } finally {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

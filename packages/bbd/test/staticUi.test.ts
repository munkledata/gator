import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveStaticUi } from "../src/api/staticUi";

const INDEX_HTML = "<!doctype html><title>SPA</title><div id=root></div>";
const APP_JS = "console.log('hello');";
const LOGO_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DATA_BIN = Buffer.from([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef, 0x7f]);
const SECRET = "TOP-SECRET-OUTSIDE-THE-ROOT";

function tmpDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `bbd-${prefix}-`));
}

/**
 * A parent dir holding `dist/` (the served root) plus a sibling `secret.txt` OUTSIDE
 * `dist/`, so path-traversal tests have a real file to (fail to) escape to.
 */
function buildUiDir(opts?: { withIndex?: boolean }): { root: string; parent: string } {
    const parent = tmpDir("staticui");
    const root = path.join(parent, "dist");
    fs.mkdirSync(path.join(root, "assets"), { recursive: true });
    if (opts?.withIndex !== false) fs.writeFileSync(path.join(root, "index.html"), INDEX_HTML);
    fs.writeFileSync(path.join(root, "assets", "app.js"), APP_JS);
    fs.writeFileSync(path.join(root, "logo.png"), LOGO_PNG);
    fs.writeFileSync(path.join(root, "data.bin"), DATA_BIN);
    fs.writeFileSync(path.join(parent, "secret.txt"), SECRET);
    return { root, parent };
}

function appFor(root: string, before?: (app: ReturnType<typeof Fastify>) => void) {
    const app = Fastify();
    before?.(app);
    serveStaticUi(app, root);
    return app;
}

test("'/' and unknown SPA routes serve index.html with text/html + the CSP/anti-frame headers (audit S9)", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        for (const url of ["/", "/settings/foo"]) {
            const res = await app.inject({ method: "GET", url });
            assert.equal(res.statusCode, 200, url);
            assert.match(res.headers["content-type"] as string, /text\/html/, url);
            assert.equal(res.body, INDEX_HTML, url);
            assert.ok(res.headers["content-security-policy"], `CSP header on ${url}`);
            assert.equal(res.headers["x-frame-options"], "DENY", url);
        }
    } finally {
        await app.close();
    }
});

test("a real asset is served with the right MIME and NO CSP header on non-HTML", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        const js = await app.inject({ method: "GET", url: "/assets/app.js" });
        assert.equal(js.statusCode, 200);
        assert.match(js.headers["content-type"] as string, /text\/javascript/);
        assert.equal(js.body, APP_JS);
        assert.equal(js.headers["content-security-policy"], undefined, "no CSP on JS");
        assert.equal(js.headers["x-frame-options"], undefined);

        const png = await app.inject({ method: "GET", url: "/logo.png" });
        assert.equal(png.statusCode, 200);
        assert.equal(png.headers["content-type"], "image/png");
        assert.deepEqual(png.rawPayload, LOGO_PNG);
        assert.equal(png.headers["content-security-policy"], undefined, "no CSP on PNG");
    } finally {
        await app.close();
    }
});

test("a real file with an unmapped extension falls back to application/octet-stream and gets no CSP header", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        const res = await app.inject({ method: "GET", url: "/data.bin" });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["content-type"], "application/octet-stream");
        assert.deepEqual(res.rawPayload, DATA_BIN);
        assert.equal(res.headers["content-security-policy"], undefined, "no CSP on octet-stream");
        assert.equal(res.headers["x-frame-options"], undefined);
    } finally {
        await app.close();
    }
});

test("a request resolving to an existing directory (not a file) serves index.html, not directory content", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        // `assets/` exists as a directory under the root; isFile() is false so it must
        // fall through to index.html rather than serving anything from the directory.
        const res = await app.inject({ method: "GET", url: "/assets" });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] as string, /text\/html/);
        assert.equal(res.body, INDEX_HTML);
        assert.ok(!res.body.includes(APP_JS), "must not leak directory contents");
    } finally {
        await app.close();
    }
});

test("path traversal cannot escape the root — literal and %2e-encoded '..' fall back to index.html", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        for (const url of ["/../secret.txt", "/%2e%2e/secret.txt"]) {
            const res = await app.inject({ method: "GET", url });
            assert.equal(res.statusCode, 200, url);
            assert.equal(res.body, INDEX_HTML, `must serve index, not the sibling secret: ${url}`);
            assert.ok(!res.body.includes(SECRET), `must not leak the out-of-root file: ${url}`);
        }
    } finally {
        await app.close();
    }
});

test("'/api/*' and '/socket.io*' fall through via callNotFound (a pre-registered API route still answers)", async () => {
    const { root } = buildUiDir();
    const app = appFor(root, a => {
        a.get("/api/v1/ping", async () => ({ pong: true }));
    });
    try {
        const ping = await app.inject({ method: "GET", url: "/api/v1/ping" });
        assert.equal(ping.statusCode, 200);
        assert.deepEqual(ping.json(), { pong: true });

        // An unregistered /api/* path is NOT swallowed into index.html — it 404s.
        const missing = await app.inject({ method: "GET", url: "/api/x" });
        assert.equal(missing.statusCode, 404);
        assert.notEqual(missing.body, INDEX_HTML);

        const socket = await app.inject({ method: "GET", url: "/socket.io/?EIO=4" });
        assert.equal(socket.statusCode, 404);
        assert.notEqual(socket.body, INDEX_HTML);
    } finally {
        await app.close();
    }
});

test("a missing index.html yields a plain 404", async () => {
    const { root } = buildUiDir({ withIndex: false });
    const app = appFor(root);
    try {
        const res = await app.inject({ method: "GET", url: "/anything" });
        assert.equal(res.statusCode, 404);
        assert.match(res.headers["content-type"] as string, /text\/plain/);
    } finally {
        await app.close();
    }
});

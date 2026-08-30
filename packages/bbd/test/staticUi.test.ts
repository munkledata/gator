import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveStaticUi } from "../src/api/staticUi";
import { createSafeFastifyFrameworkErrors } from "../src/api/frameworkErrors";
import { createConsoleLogger } from "../src/core/logger";

const INDEX_HTML = "<!doctype html><title>SPA</title><div id=root></div>";
const APP_JS = "console.log('hello');";
const LOGO_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DATA_BIN = Buffer.from([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef, 0x7f]);
const SECRET = "TOP-SECRET-OUTSIDE-THE-ROOT";
const FRAMEWORK_ERRORS = createSafeFastifyFrameworkErrors(
    createConsoleLogger("static-ui-test", { level: "fatal", sink: () => undefined })
);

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
    fs.writeFileSync(path.join(root, "logo192.png"), LOGO_PNG);
    fs.writeFileSync(path.join(root, "assets", "data.bin"), DATA_BIN);
    fs.writeFileSync(path.join(parent, "secret.txt"), SECRET);
    return { root, parent };
}

function appFor(root: string, before?: (app: ReturnType<typeof Fastify>) => void) {
    const app = Fastify({ frameworkErrors: FRAMEWORK_ERRORS });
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

function assertStaticSecurityHeaders(headers: Record<string, unknown>): void {
    assert.equal(typeof headers["content-security-policy"], "string");
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["x-frame-options"], "DENY");
    assert.equal(headers["referrer-policy"], "no-referrer");
    assert.equal(headers["cache-control"], "no-store");
}

test("a real asset is served with the right MIME and security headers on every content type", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        const js = await app.inject({ method: "GET", url: "/assets/app.js" });
        assert.equal(js.statusCode, 200);
        assert.match(js.headers["content-type"] as string, /text\/javascript/);
        assert.equal(js.body, APP_JS);
        assertStaticSecurityHeaders(js.headers);

        const png = await app.inject({ method: "GET", url: "/logo192.png" });
        assert.equal(png.statusCode, 200);
        assert.equal(png.headers["content-type"], "image/png");
        assert.deepEqual(png.rawPayload, LOGO_PNG);
        assertStaticSecurityHeaders(png.headers);
    } finally {
        await app.close();
    }
});

test("HEAD returns static headers without opening an unconsumed file stream", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    const originalCreateReadStream = fs.createReadStream;
    let streamsOpened = 0;
    try {
        fs.createReadStream = ((...args: Parameters<typeof fs.createReadStream>) => {
            streamsOpened += 1;
            return originalCreateReadStream(...args);
        }) as typeof fs.createReadStream;

        for (let request = 0; request < 100; request += 1) {
            const res = await app.inject({ method: "HEAD", url: "/assets/app.js" });
            assert.equal(res.statusCode, 200);
            assert.equal(res.body, "");
            assert.match(res.headers["content-type"] as string, /text\/javascript/);
            assert.equal(res.headers["content-length"], String(Buffer.byteLength(APP_JS)));
            assertStaticSecurityHeaders(res.headers);
        }
        assert.equal(streamsOpened, 0, "HEAD must not delegate descriptor cleanup to the transport");
    } finally {
        fs.createReadStream = originalCreateReadStream;
        await app.close();
    }
});

test("a real file with an unmapped extension stays opaque and receives the static security policy", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        const res = await app.inject({ method: "GET", url: "/assets/data.bin" });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["content-type"], "application/octet-stream");
        assert.deepEqual(res.rawPayload, DATA_BIN);
        assertStaticSecurityHeaders(res.headers);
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

test("symlinked assets cannot escape the real served root", async () => {
    const { root, parent } = buildUiDir();
    const outsideFile = path.join(parent, "secret.txt");
    const outsideDirectory = path.join(parent, "outside-assets");
    fs.mkdirSync(outsideDirectory);
    fs.writeFileSync(path.join(outsideDirectory, "nested.txt"), SECRET);
    fs.symlinkSync(outsideFile, path.join(root, "assets", "outside-file.txt"));
    fs.symlinkSync(outsideDirectory, path.join(root, "linked-assets"));
    const app = appFor(root);
    try {
        for (const url of ["/assets/outside-file.txt", "/linked-assets/nested.txt"]) {
            const res = await app.inject({ method: "GET", url });
            assert.equal(res.statusCode, 404, url);
            assert.equal(res.body, "Not found", url);
            assert.equal(res.body.includes(SECRET), false, url);
            assertStaticSecurityHeaders(res.headers);
        }
    } finally {
        await app.close();
    }
});

test("malformed percent-encoding and decoded NULs return a fixed safe 400", async () => {
    const { root } = buildUiDir();
    const app = appFor(root);
    try {
        for (const url of ["/bad-%E0%A4%A", "/assets/app.js%00.txt"]) {
            const res = await app.inject({ method: "GET", url });
            assert.equal(res.statusCode, 400, url);
            assert.equal(res.body, "Bad request", url);
            assert.equal(res.body.includes("URI malformed"), false, url);
            assertStaticSecurityHeaders(res.headers);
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
        for (const url of ["/api", "/api/x"]) {
            const missing = await app.inject({ method: "GET", url });
            assert.equal(missing.statusCode, 404, url);
            assert.notEqual(missing.body, INDEX_HTML, url);
        }

        const socket = await app.inject({ method: "GET", url: "/socket.io/?EIO=4" });
        assert.equal(socket.statusCode, 404);
        assert.notEqual(socket.body, INDEX_HTML);
    } finally {
        await app.close();
    }
});

test("Electron shell bundles and source maps outside the UI allowlist are never published", async () => {
    const { root } = buildUiDir();
    const shellCanary = "PRIVATE_ELECTRON_SHELL_SOURCE_CANARY";
    for (const file of ["main.js", "main.js.map", "preload.js", "preload.js.map"]) {
        fs.writeFileSync(path.join(root, file), `${shellCanary}:${file}`);
    }
    const app = appFor(root);
    try {
        for (const url of [
            "/main.js",
            "/main.js.map",
            "/preload.js",
            "/preload.js.map",
            "/assets/../main.js"
        ]) {
            const response = await app.inject({ method: "GET", url });
            assert.equal(response.statusCode, 200, url);
            assert.equal(response.body, INDEX_HTML, url);
            assert.equal(response.body.includes(shellCanary), false, url);
            assert.match(response.headers["content-type"] as string, /text\/html/, url);
        }
    } finally {
        await app.close();
    }
});

test("an assets symlink cannot disguise a blocked Electron shell bundle", async () => {
    const { root } = buildUiDir();
    const shellCanary = "PRIVATE_INTERNAL_SHELL_SYMLINK_CANARY";
    fs.writeFileSync(path.join(root, "main.js"), shellCanary);
    fs.symlinkSync(path.join("..", "main.js"), path.join(root, "assets", "linked.js"));
    const app = appFor(root);
    try {
        const response = await app.inject({ method: "GET", url: "/assets/linked.js" });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, INDEX_HTML);
        assert.equal(response.body.includes(shellCanary), false);
        assert.match(response.headers["content-type"] as string, /text\/html/);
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
        assertStaticSecurityHeaders(res.headers);
    } finally {
        await app.close();
    }
});

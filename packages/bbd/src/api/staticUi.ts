import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { setSecurityHeaders } from "./securityHeaders";

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf"
};

// Vite emits executable chunks under assets/. Only these reviewed public files belong at the
// bundle root. This is defense in depth: even if the Electron shell accidentally points at a
// directory containing main.js/preload.js and their source maps, the daemon will not publish them.
const ALLOWED_ROOT_FILES = new Set([
    "favicon.ico",
    "index.html",
    "logo192.png",
    "logo512.png",
    "manifest.json",
    "robots.txt",
    "tray-icon-dark.png"
]);

// Node does not expose Darwin's O_NOFOLLOW_ANY SDK constant. Opening the already-canonicalized
// asset with this flag prevents a path-component symlink swap between realpath() and open().
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

type ResolvedStaticFile =
    | { kind: "file"; path: string }
    | { kind: "missing" }
    | { kind: "unsafe" };

function isErrno(error: unknown, ...codes: string[]): boolean {
    return (
        error instanceof Error &&
        "code" in error &&
        codes.includes(String((error as NodeJS.ErrnoException).code ?? ""))
    );
}

function isContained(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/** Resolve symlinks before containment. A lexical path inside root may point outside it. */
function resolveStaticFile(root: string, candidate: string): ResolvedStaticFile {
    let canonical: string;
    try {
        canonical = fs.realpathSync(candidate);
    } catch (error) {
        if (isErrno(error, "ENOENT", "ENOTDIR")) return { kind: "missing" };
        return { kind: "unsafe" };
    }
    if (!isContained(root, canonical)) return { kind: "unsafe" };

    try {
        const stats = fs.lstatSync(canonical);
        return stats.isFile() && !stats.isSymbolicLink()
            ? { kind: "file", path: canonical }
            : { kind: "missing" };
    } catch {
        return { kind: "unsafe" };
    }
}

function resolveStaticIndexFile(root: string, indexPath: string): ResolvedStaticFile {
    const resolved = resolveStaticFile(root, indexPath);
    if (resolved.kind === "file" && resolved.path !== indexPath) return { kind: "unsafe" };
    return resolved;
}

function openVerifiedStaticFile(filePath: string): { fd: number; size: number } {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for static file serving");
    }
    if (typeof fs.constants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for static file serving");
    }
    const noFollow = process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow);
    try {
        const stats = fs.fstatSync(fd, { bigint: true });
        if (!stats.isFile()) throw new Error("static asset is not a regular file");
        if (stats.size < 0n || stats.size > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error("static asset size cannot be represented safely");
        }
        return { fd, size: Number(stats.size) };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function openStaticFileSnapshot(filePath: string): { stream: Readable; size: number } {
    const { fd, size } = openVerifiedStaticFile(filePath);
    if (size === 0) {
        fs.closeSync(fd);
        return { stream: Readable.from([], { objectMode: false }), size };
    }
    try {
        return {
            stream: fs.createReadStream(filePath, {
                fd,
                autoClose: true,
                start: 0,
                end: size - 1
            }),
            size
        };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function staticFileSize(filePath: string): number {
    const { fd, size } = openVerifiedStaticFile(filePath);
    fs.closeSync(fd);
    return size;
}

function isAllowedBundlePath(root: string, lexical: string): boolean {
    const relative = path.relative(root, lexical);
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
        return false;
    }
    const bundlePath = relative.split(path.sep).join("/");
    return ALLOWED_ROOT_FILES.has(bundlePath) || bundlePath.startsWith("assets/");
}

function setStaticResponseHeaders(reply: Parameters<typeof setSecurityHeaders>[0]): void {
    // The admin bundle is local operator code. Never let a stale document or asset survive a
    // daemon upgrade, and apply the same content-sniffing/referrer/CSP policy to every MIME type.
    setSecurityHeaders(reply);
    reply.header("Cache-Control", "no-store");
}

/**
 * Serves a built single-page UI bundle from `dir`. The API routes (`/api/*`,
 * `/socket.io`) are registered first and take precedence over this wildcard, so this
 * only handles the rest: a real asset if one exists under `dir` (path-traversal
 * guarded), otherwise `index.html` for client-side routing. No extra dependency —
 * just `node:fs` — which keeps the bundle the Electron shell forks lean.
 */
export function serveStaticUi(app: FastifyInstance, dir: string): void {
    const root = fs.realpathSync(path.resolve(dir));
    if (!fs.statSync(root).isDirectory()) throw new Error("static UI root is not a directory");
    const indexHtml = path.join(root, "index.html");

    app.get("/*", async (req, reply) => {
        let urlPath: string;
        try {
            urlPath = decodeURIComponent(req.url.split("?")[0] ?? "/");
        } catch {
            setStaticResponseHeaders(reply);
            return reply.code(400).type("text/plain").send("Bad request");
        }
        if (urlPath === "/api" || urlPath.startsWith("/api/") || urlPath.startsWith("/socket.io")) {
            return reply.callNotFound();
        }
        if (urlPath.includes("\0")) {
            setStaticResponseHeaders(reply);
            return reply.code(400).type("text/plain").send("Bad request");
        }

        const lexical = path.resolve(root, `.${urlPath}`);
        if (!isContained(root, lexical)) {
            setStaticResponseHeaders(reply);
            return reply.code(404).type("text/plain").send("Not found");
        }
        const requested = resolveStaticFile(root, lexical);
        if (requested.kind === "unsafe") {
            setStaticResponseHeaders(reply);
            return reply.code(404).type("text/plain").send("Not found");
        }
        // Apply the public-bundle allowlist to the canonical target, not merely the requested
        // spelling. Otherwise an in-root symlink such as assets/chunk.js -> ../main.js can turn a
        // blocked Electron shell bundle into an apparently allowed Vite asset. The SPA fallback
        // is narrower: its canonical target must still be the actual index document.
        const selected = requested.kind === "file" && isAllowedBundlePath(root, requested.path)
            ? requested
            : resolveStaticIndexFile(root, indexHtml);
        if (selected.kind !== "file") {
            setStaticResponseHeaders(reply);
            return reply.code(404).type("text/plain").send("Not found");
        }

        const contentType = MIME[path.extname(selected.path).toLowerCase()] ?? "application/octet-stream";
        setStaticResponseHeaders(reply);
        reply.header("Content-Type", contentType);
        // Fastify exposes HEAD automatically for GET routes. Open/fstat/close the descriptor here
        // instead of creating an unconsumed stream, so HEAD reports the real representation size
        // and fails safely if the file disappeared after resolution.
        if (req.method === "HEAD") {
            try {
                reply.header("Content-Length", String(staticFileSize(selected.path)));
                // send() rewrites Content-Length to zero for an explicit empty payload. HEAD is
                // allowed to advertise the GET representation length while sending no bytes.
                // Fastify buffers reply headers until send(), so copy that reviewed set before
                // taking ownership of the bodyless raw response.
                for (const [name, value] of Object.entries(reply.getHeaders())) {
                    if (value !== undefined) reply.raw.setHeader(name, value);
                }
                reply.raw.statusCode = reply.statusCode;
                reply.hijack();
                reply.raw.end();
                return reply;
            } catch {
                return reply.code(404).type("text/plain").send("Not found");
            }
        }
        let opened: ReturnType<typeof openStaticFileSnapshot>;
        try {
            opened = openStaticFileSnapshot(selected.path);
        } catch {
            return reply.code(404).type("text/plain").send("Not found");
        }
        let handedOff = false;
        try {
            reply.header("Content-Length", String(opened.size));
            const response = reply.send(opened.stream);
            handedOff = true;
            return response;
        } catch {
            reply.removeHeader("Content-Length");
            return reply.code(404).type("text/plain").send("Not found");
        } finally {
            if (!handedOff) opened.stream.destroy();
        }
    });
}

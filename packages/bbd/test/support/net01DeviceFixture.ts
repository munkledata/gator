import path from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";

import { URL_PREVIEW_MAX_HTML_BYTES, urlPreviewProxyTestAdapter } from "../../src/networking/urlPreviewProxy";
import type {
    OutboundResponseLike,
    PinnedOutboundRequestInit,
    ValidatedOutboundTarget
} from "../../src/networking/outboundRequest";
import { TestBackendHost } from "./TestBackendHost";

const PUBLIC_ADDRESS = "93.184.216.34";
const PRIVATE_ADDRESS = "127.0.0.1";
const PORT = Number(process.env.NET01_FIXTURE_PORT ?? "0");

if (!Number.isSafeInteger(PORT) || PORT < 0 || PORT > 65_535) {
    throw new Error("NET01_FIXTURE_PORT must be an integer from 0 through 65535");
}

async function readPassword(): Promise<string> {
    process.stdout.write("NET01_PASSWORD_READY\n");
    process.stdin.setEncoding("utf8");
    const password = await new Promise<string>((resolve, reject) => {
        let buffered = "";
        const cleanup = (): void => {
            process.stdin.off("data", onData);
            process.stdin.off("end", onEnd);
            process.stdin.pause();
        };
        const onEnd = (): void => {
            cleanup();
            reject(new Error("NET-01 fixture password input ended before a line was received"));
        };
        const onData = (chunk: string): void => {
            buffered += chunk;
            if (buffered.length > 256) {
                cleanup();
                reject(new Error("NET-01 fixture password input exceeded 256 characters"));
                return;
            }
            const newline = buffered.indexOf("\n");
            if (newline < 0) return;
            const line = buffered.slice(0, newline).replace(/\r$/, "");
            cleanup();
            resolve(line);
        };
        process.stdin.on("data", onData);
        process.stdin.once("end", onEnd);
        process.stdin.resume();
    });
    if (password.length < 16 || password.length > 128) {
        throw new Error("NET-01 fixture password must contain 16 through 128 characters");
    }
    return password;
}

const PASSWORD = await readPassword();

const VALID_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg==",
    "base64"
);
const VALID_JPEG = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAIAAgMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APuv9m/wH4a1L9nj4XXd34d0m6u7jwtpcs089jE8kjtaRFmZiuSSSSSeua6+KOHsmpZ9j6dPB0lFVqqSVOCSSnKyStsfP1MlyvHzeMxmFp1KtR80pShGUpSlrKUpNNuTbbbbbbd2f//Z",
    "base64"
);

const dimensionBomb = Buffer.from(VALID_PNG);
dimensionBomb.writeUInt32BE(5_000, 16);
dimensionBomb.writeUInt32BE(4_000, 20);

type ObserverEvent = Readonly<{
    sequence: number;
    kind: "resolve" | "request" | "cancel";
    hostname: string;
    path?: string;
}>;

const events: ObserverEvent[] = [];
let sequence = 0;

function record(kind: ObserverEvent["kind"], hostname: string, requestPath?: string): void {
    const event: ObserverEvent = {
        sequence: ++sequence,
        kind,
        hostname,
        ...(requestPath ? { path: requestPath } : {})
    };
    events.push(event);
    process.stdout.write(`NET01_EVENT ${JSON.stringify(event)}\n`);
}

interface FakeResponseOptions {
    status?: number;
    headers?: Readonly<Record<string, string>>;
    body?: Buffer;
    chunks?: readonly Buffer[];
    peerAddress?: string;
    onCancel?: () => void;
}

function fakeResponse(target: ValidatedOutboundTarget, options: FakeResponseOptions): OutboundResponseLike {
    const chunks = options.chunks ?? [options.body ?? Buffer.alloc(0)];
    let offset = 0;
    const normalizedHeaders = new Map(
        Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])
    );
    const cancel = async (): Promise<void> => {
        offset = chunks.length;
        options.onCancel?.();
    };
    const status = options.status ?? 200;
    return {
        ok: status >= 200 && status < 300,
        status,
        url: target.url.href,
        peerAddress: options.peerAddress ?? target.addresses[0],
        closed: Promise.resolve(),
        headers: { get: name => normalizedHeaders.get(name.toLowerCase()) ?? null },
        body: {
            getReader: () => ({
                async read() {
                    const value = chunks[offset];
                    offset += 1;
                    return value === undefined ? { done: true } : { done: false, value };
                },
                cancel
            }),
            cancel
        }
    };
}

function page(title: string, imageUrl?: string): Buffer {
    const image = imageUrl ? `<meta property="og:image" content="${imageUrl}">` : "";
    return Buffer.from(
        `<title>${title}</title><meta property="og:title" content="${title}">` +
            '<meta property="og:description" content="Synthetic NET-01 device proof">' +
            '<meta property="og:site_name" content="Spoofed Trusted Bank">' +
            image
    );
}

function html(target: ValidatedOutboundTarget, body: Buffer): OutboundResponseLike {
    return fakeResponse(target, {
        headers: { "content-type": "text/html; charset=utf-8", "content-length": String(body.length) },
        body
    });
}

function stalledResponse(target: ValidatedOutboundTarget, init: PinnedOutboundRequestInit): OutboundResponseLike {
    const cancel = async (): Promise<void> => {
        record("cancel", target.url.hostname, target.url.pathname);
    };
    return {
        ok: true,
        status: 200,
        url: target.url.href,
        peerAddress: target.addresses[0],
        closed: Promise.resolve(),
        headers: { get: name => (name.toLowerCase() === "content-type" ? "text/html" : null) },
        body: {
            getReader: () => ({
                read: () =>
                    new Promise<never>((_resolve, reject) => {
                        const fail = (): void =>
                            reject(Object.assign(new Error("synthetic stalled body aborted"), { name: "AbortError" }));
                        if (init.signal.aborted) fail();
                        else init.signal.addEventListener("abort", fail, { once: true });
                    }),
                cancel
            }),
            cancel
        }
    };
}

const resolver = async (hostname: string) => {
    if (!FIXTURE_HOSTS.has(hostname)) throw new Error("unexpected NET-01 fixture host");
    record("resolve", hostname);
    if (hostname === "initial-private.preview.test") {
        return [{ address: PRIVATE_ADDRESS, family: 4 as const }];
    }
    if (hostname === "mixed.preview.test") {
        return [
            { address: PUBLIC_ADDRESS, family: 4 as const },
            { address: PRIVATE_ADDRESS, family: 4 as const }
        ];
    }
    return [{ address: PUBLIC_ADDRESS, family: 4 as const }];
};

const requester = async (target: ValidatedOutboundTarget, init: PinnedOutboundRequestInit) => {
    const forbiddenHeaders = Object.keys(init.headers).filter(name => /authorization|cookie|referer/i.test(name));
    if (forbiddenHeaders.length > 0) {
        throw new Error(`preview request leaked forbidden headers: ${forbiddenHeaders.join(",")}`);
    }
    const bodyBytes = typeof init.body === "string" ? Buffer.byteLength(init.body, "utf8") : init.body.byteLength;
    if (init.method !== "GET" || init.redirect !== "manual" || bodyBytes !== 0) {
        throw new Error("preview request violated the fixed outbound request contract");
    }
    const { hostname, pathname } = target.url;
    if (!FIXTURE_HOSTS.has(hostname)) throw new Error("unexpected NET-01 fixture host");
    record("request", hostname, pathname);

    if (hostname === "good-png.preview.test") {
        return html(
            target,
            page("PNG preview — hostname must remain good-png.preview.test", "https://asset-png.preview.test/image.png")
        );
    }
    if (hostname === "asset-png.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "image/png", "content-length": String(VALID_PNG.length) },
            body: VALID_PNG
        });
    }
    if (hostname === "good-jpeg.preview.test") {
        return html(target, page("JPEG preview", "https://asset-jpeg.preview.test/image.jpg"));
    }
    if (hostname === "asset-jpeg.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "image/jpeg", "content-length": String(VALID_JPEG.length) },
            body: VALID_JPEG
        });
    }
    if (hostname === "redirect-private.preview.test") {
        return fakeResponse(target, { status: 302, headers: { location: "https://127.0.0.1/private" } });
    }
    if (hostname === "rebind.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "text/html" },
            body: page("must never render"),
            peerAddress: PRIVATE_ADDRESS,
            onCancel: () => record("cancel", hostname, pathname)
        });
    }
    if (hostname === "image-redirect.preview.test") {
        return html(
            target,
            page("Safe text after blocked image", "https://image-redirect-asset.preview.test/image.png")
        );
    }
    if (hostname === "image-redirect-asset.preview.test") {
        return fakeResponse(target, { status: 302, headers: { location: "https://127.0.0.1/private-image" } });
    }
    if (hostname === "loop.preview.test") {
        return fakeResponse(target, { status: 302, headers: { location: "https://loop.preview.test/again" } });
    }
    if (hostname.startsWith("slow-") && hostname.endsWith(".preview.test")) {
        return stalledResponse(target, init);
    }
    if (hostname === "forged-type.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "application/json" },
            body: page("must never render")
        });
    }
    if (hostname === "compressed.preview.test") {
        const body = gzipSync(Buffer.alloc(URL_PREVIEW_MAX_HTML_BYTES + 1, 0x61));
        return fakeResponse(target, {
            headers: { "content-type": "text/html", "content-encoding": "gzip" },
            body
        });
    }
    if (hostname === "chunked.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "text/html" },
            chunks: [Buffer.alloc(URL_PREVIEW_MAX_HTML_BYTES), Buffer.from("x")]
        });
    }
    if (hostname === "dimension.preview.test") {
        return html(target, page("Safe text after oversized image", "https://dimension-asset.preview.test/image.png"));
    }
    if (hostname === "dimension-asset.preview.test") {
        return fakeResponse(target, {
            headers: { "content-type": "image/png", "content-length": String(dimensionBomb.length) },
            body: dimensionBomb
        });
    }
    throw new Error("unexpected NET-01 fixture host");
};

const previewProxy = urlPreviewProxyTestAdapter.create({ resolver, request: requester });

const messageCases = [
    ["Initial private DNS", "https://initial-private.preview.test/article"],
    ["Mixed public/private DNS", "https://mixed.preview.test/article"],
    ["Public redirect to private", "https://redirect-private.preview.test/article"],
    ["DNS rebinding peer mismatch", "https://rebind.preview.test/article"],
    ["Nested image private redirect", "https://image-redirect.preview.test/article"],
    ["Redirect loop", "https://loop.preview.test/start"],
    ["Forged HTML content type", "https://forged-type.preview.test/article"],
    ["Compressed expansion", "https://compressed.preview.test/article"],
    ["Chunked body over limit", "https://chunked.preview.test/article"],
    ["Oversized image dimensions", "https://dimension.preview.test/article"],
    ["Slow hop A", "https://slow-a.preview.test/article"],
    ["Slow hop B", "https://slow-b.preview.test/article"],
    ["Slow hop C", "https://slow-c.preview.test/article"],
    ["Slow hop D", "https://slow-d.preview.test/article"],
    ["Inert file scheme", "file:///private/net01-must-not-open"],
    ["Inert content scheme", "content://net01-must-not-open/item"],
    ["Inert script scheme", "javascript:alert('net01-must-not-run')"],
    ["JPEG native decoder", "https://good-jpeg.preview.test/article"],
    ["PNG duplicate one", "https://good-png.preview.test/article"],
    ["PNG duplicate two", "https://good-png.preview.test/article"]
] as const;

const FIXTURE_HOSTS = new Set([
    ...messageCases.flatMap(([, rawUrl]) => {
        try {
            const url = new URL(rawUrl);
            return url.protocol === "https:" ? [url.hostname] : [];
        } catch {
            return [];
        }
    }),
    "asset-jpeg.preview.test",
    "asset-png.preview.test",
    "dimension-asset.preview.test",
    "image-redirect-asset.preview.test"
]);

function seedMessages(host: TestBackendHost): void {
    const database = new Database(path.join(host.messagesDir, "chat.db"));
    try {
        database.transaction(() => {
            database.prepare("DELETE FROM chat_message_join").run();
            database.prepare("DELETE FROM message").run();
            const insertMessage = database.prepare(
                "INSERT INTO message(guid, text, date, handle_id, is_from_me, associated_message_type) " +
                    "VALUES (?, ?, ?, 0, 0, 0)"
            );
            const join = database.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, ?)");
            for (const [index, [label, url]] of messageCases.entries()) {
                const result = insertMessage.run(
                    `net01-${String(index + 1).padStart(2, "0")}`,
                    `${label}\n${url}`,
                    1_000 + index
                );
                join.run(result.lastInsertRowid);
            }
        })();
    } finally {
        database.close();
    }
}

function printSummary(): void {
    const byHost: Record<string, { resolve: number; request: number; cancel: number }> = {};
    for (const event of events) {
        const counts = (byHost[event.hostname] ??= { resolve: 0, request: 0, cancel: 0 });
        counts[event.kind] += 1;
    }
    process.stdout.write(`NET01_SUMMARY ${JSON.stringify({ eventCount: events.length, byHost })}\n`);
}

const host = await TestBackendHost.create({
    password: PASSWORD,
    port: PORT,
    messageBackupFixture: true,
    urlPreviewProxy: previewProxy
});
try {
    seedMessages(host);
} catch (error) {
    await host.close();
    throw error;
}

let closing: Promise<void> | undefined;
const close = (): Promise<void> => {
    closing ??= (async () => {
        printSummary();
        await host.close();
        process.stdout.write("NET01_CLOSED\n");
    })();
    return closing;
};

let shutdownRequested = false;
const shutdown = (exitCode: number): void => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    process.stdin.pause();
    void close().then(
        () => process.exit(exitCode),
        () => {
            process.stderr.write("NET01_CLOSE_FAILED\n");
            process.exit(1);
        }
    );
};

process.stdout.write(
    `NET01_READY ${JSON.stringify({ port: host.port, cases: messageCases.length, rootOwner: "temporary" })}\n`
);
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
    for (const command of chunk
        .toString("utf8")
        .split(/\r?\n/)
        .map((value: string) => value.trim())) {
        if (command === "summary") printSummary();
        if (command === "stop") shutdown(0);
    }
});
process.stdin.once("end", () => shutdown(0));
process.stdin.once("close", () => shutdown(0));
process.on("SIGHUP", () => shutdown(129));
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
if (process.stdin.readableEnded || process.stdin.destroyed) shutdown(0);
else process.stdin.resume();

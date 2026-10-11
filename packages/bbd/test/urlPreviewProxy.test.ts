import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { test } from "node:test";
import {
    URL_PREVIEW_MAX_HTML_BYTES,
    URL_PREVIEW_MAX_IMAGE_BYTES,
    UrlPreviewDnsResolutionGate,
    UrlPreviewProxyError,
    UrlPreviewRateLimiter,
    parsePreviewMetadata,
    urlPreviewProxyTestAdapter
} from "../src/networking/urlPreviewProxy";
import { OutboundCircuitBreaker } from "../src/networking/outboundRequest";
import type {
    OutboundResponseLike,
    PinnedOutboundRequestInit,
    ValidatedOutboundTarget
} from "../src/networking/outboundRequest";

const PUBLIC_ADDRESS = "93.184.216.34";
const VALID_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg==",
    "base64"
);

interface FakeResponseOptions {
    status?: number;
    headers?: Record<string, string>;
    body?: Buffer;
    chunks?: Buffer[];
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
    return {
        ok: (options.status ?? 200) >= 200 && (options.status ?? 200) < 300,
        status: options.status ?? 200,
        url: target.url.href,
        peerAddress: target.addresses[0],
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

function publicResolver(hostnames: string[] = []) {
    return async (hostname: string) => {
        hostnames.push(hostname);
        return [{ address: PUBLIC_ADDRESS, family: 4 }];
    };
}

/** Load one preview through the proxy, answering the page request with `page`. */
async function previewOf(page: FakeResponseOptions) {
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => fakeResponse(target, page)
    });
    await proxy.service.start();
    try {
        return await proxy.preview("https://page.example.test/article", "source-a");
    } finally {
        await proxy.service.stop?.();
    }
}

/** An article of about 300 KiB whose preview metadata sits in its head, like an ordinary news page. */
function largeArticle(): Buffer {
    const head =
        "<html><head><title>Fallback title</title>" +
        '<meta property="og:title" content="Large article">' +
        '<meta property="og:description" content="Found in the head">' +
        "</head><body>";
    const paragraph = `<p>${"Ordinary article text. ".repeat(40)}</p>\n`;
    return Buffer.from(head + paragraph.repeat(Math.ceil((300 * 1_024) / paragraph.length)));
}

test("metadata parsing applies reviewed priority, normalization, and field bounds", () => {
    const parsed = parsePreviewMetadata(`
        <html><head>
          <title>Fallback title</title>
          <meta name="description" content="fallback description">
          <meta name="twitter:title" content="Twitter title">
          <meta property="og:title" content="  Open\u202e   Graph  title  ">
          <meta property="og:description" content="Open Graph description">
          <meta property="og:site_name" content="Example Site">
          <meta property="og:image" content="/preview.png">
        </head></html>
    `);
    assert.deepEqual(parsed, {
        title: "Open Graph title",
        description: "Open Graph description",
        siteName: "Example Site",
        imageUrl: "/preview.png"
    });

    const bounded = parsePreviewMetadata(`<meta property="og:title" content="${"😀".repeat(400)}">`);
    assert.equal([...bounded.title!].length, 300);
});

test("maximum-body deep nesting stops at the token budget well before the deadline", () => {
    const token = "<div>";
    const html = token.repeat(Math.floor(URL_PREVIEW_MAX_HTML_BYTES / token.length));
    assert.ok(Buffer.byteLength(html, "utf8") <= URL_PREVIEW_MAX_HTML_BYTES);
    assert.ok(Buffer.byteLength(html, "utf8") > URL_PREVIEW_MAX_HTML_BYTES - token.length);
    const startedAt = performance.now();
    assert.deepEqual(parsePreviewMetadata(html), { title: null, description: null, siteName: null, imageUrl: null });
    assert.ok(performance.now() - startedAt < 1_000, "bounded token parsing must finish well before 10 seconds");
});

test("a long article keeps the metadata in its head", () => {
    // About 5,000 words is roughly 10,000 tokens, more than the parser reads.
    const article =
        '<html><head><meta property="og:title" content="Long article">' +
        '<meta property="og:description" content="About five thousand words"></head>' +
        `<body><p>${"word ".repeat(5_000)}</p></body></html>`;
    assert.deepEqual(parsePreviewMetadata(article), {
        title: "Long article",
        description: "About five thousand words",
        siteName: null,
        imageUrl: null
    });
});

test("a long list without closing tags keeps its metadata", () => {
    // HTML lets </li> be left out, so these 130 items are valid even though none is closed.
    const page =
        '<meta property="og:title" content="Long list">' +
        '<meta property="og:description" content="Items without end tags">' +
        `<ul>${"<li>item".repeat(130)}</ul>`;
    assert.deepEqual(parsePreviewMetadata(page), {
        title: "Long list",
        description: "Items without end tags",
        siteName: null,
        imageUrl: null
    });
});

test("proxy revalidates redirects, decompresses bounded HTML, and embeds verified image bytes", async () => {
    const resolved: string[] = [];
    const calls: Array<{ url: string; init: PinnedOutboundRequestInit }> = [];
    const html = Buffer.from(`
        <title>Fallback</title>
        <meta property="og:title" content="Bounded article">
        <meta property="og:description" content="Description">
        <meta property="og:site_name" content="Example">
        <meta property="og:image" content="https://cdn.example.test/image.png">
    `);
    const request = async (target: ValidatedOutboundTarget, init: PinnedOutboundRequestInit) => {
        calls.push({ url: target.url.href, init });
        if (target.url.hostname === "start.example.test") {
            return fakeResponse(target, {
                status: 302,
                headers: { location: "https://page.example.test/final" }
            });
        }
        if (target.url.hostname === "page.example.test") {
            const body = gzipSync(html);
            return fakeResponse(target, {
                headers: {
                    "content-type": "text/html; charset=utf-8",
                    "content-encoding": "gzip",
                    "content-length": String(body.length)
                },
                chunks: [body.subarray(0, 7), body.subarray(7)]
            });
        }
        return fakeResponse(target, {
            headers: {
                "content-type": "image/png",
                "content-length": String(VALID_PNG.length)
            },
            body: VALID_PNG
        });
    };
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(resolved),
        request
    });
    await proxy.service.start();
    try {
        const result = await proxy.preview("https://start.example.test/path#fragment", "source-a");
        assert.deepEqual(result, {
            url: "https://page.example.test/final",
            title: "Bounded article",
            description: "Description",
            siteName: "Example",
            imageDataUrl: `data:image/png;base64,${VALID_PNG.toString("base64")}`
        });
        assert.deepEqual(resolved, ["start.example.test", "page.example.test", "cdn.example.test"]);
        assert.equal(calls.length, 3);
        for (const call of calls) {
            assert.equal(call.init.method, "GET");
            assert.equal(call.init.redirect, "manual");
            assert.equal(
                typeof call.init.body === "string"
                    ? Buffer.byteLength(call.init.body, "utf8")
                    : call.init.body.byteLength,
                0
            );
            assert.equal(
                Object.keys(call.init.headers).some(name => /authorization|cookie|referer/i.test(name)),
                false
            );
        }
        assert.equal(calls[0]!.init.headers["Accept-Encoding"], "gzip, deflate, br");
        assert.equal(calls[2]!.init.headers["Accept-Encoding"], "identity");
    } finally {
        await proxy.service.stop?.();
    }
});

test("a redirect to a private address is blocked before a second request", async () => {
    let sends = 0;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => {
            sends += 1;
            return fakeResponse(target, {
                status: 302,
                headers: { location: "http://127.0.0.1/private" }
            });
        }
    });
    await proxy.service.start();
    try {
        await assert.rejects(
            proxy.preview("https://public.example.test", "source-a"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_blocked"
        );
        assert.equal(sends, 1);
    } finally {
        await proxy.service.stop?.();
    }
});

test("a response with mismatched peer attestation is discarded before failure", async () => {
    let cancelled = false;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => {
            const response = fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>must not parse</title>"),
                onCancel: () => {
                    cancelled = true;
                }
            });
            response.peerAddress = "127.0.0.1";
            return response;
        }
    });
    await proxy.service.start();
    try {
        await assert.rejects(
            proxy.preview("https://page.example.test", "source-a"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_blocked"
        );
        assert.equal(cancelled, true);
    } finally {
        await proxy.service.stop?.();
    }
});

test("decompression stops at 256 KiB, so a compression bomb resolves quickly with no metadata", async () => {
    // 1 MiB of "a" shrinks to about 1 KiB. Its last 8 bytes (the gzip checksum) are broken on purpose:
    // Gator stops decompressing at 256 KiB, long before it would reach and check them.
    const compressed = gzipSync(Buffer.alloc(4 * URL_PREVIEW_MAX_HTML_BYTES, 0x61));
    compressed.fill(0, compressed.length - 8);
    const result = await previewOf({
        headers: { "content-type": "text/html", "content-encoding": "gzip" },
        body: compressed
    });
    assert.equal(result.title, null);
    assert.equal(result.description, null);
});

test("a page over 256 KiB is read only up to 256 KiB instead of being rejected", async () => {
    const page = largeArticle();
    let cancelled = false;
    const result = await previewOf({
        headers: { "content-type": "text/html", "content-length": String(page.length) },
        chunks: [page.subarray(0, 100_000), page.subarray(100_000, 200_000), page.subarray(200_000)],
        onCancel: () => {
            cancelled = true;
        }
    });
    assert.equal(result.title, "Large article");
    assert.equal(result.description, "Found in the head");
    assert.equal(cancelled, true, "Gator stops reading the rest of the page");
});

test("a gzip page over 256 KiB keeps its head metadata", async () => {
    const result = await previewOf({
        headers: { "content-type": "text/html", "content-encoding": "gzip" },
        body: gzipSync(largeArticle())
    });
    assert.equal(result.title, "Large article");
    assert.equal(result.description, "Found in the head");
});

test("deflate and brotli pages over 256 KiB keep their head metadata too", async () => {
    for (const [encoding, body] of [
        ["deflate", deflateSync(largeArticle())],
        ["br", brotliCompressSync(largeArticle())]
    ] as const) {
        const result = await previewOf({ headers: { "content-type": "text/html", "content-encoding": encoding }, body });
        assert.equal(result.title, "Large article", encoding);
        assert.equal(result.description, "Found in the head", encoding);
    }
});

test("a cut-off gzip page still gives the metadata from the part that arrived", async () => {
    const compressed = gzipSync(largeArticle());
    const result = await previewOf({
        headers: { "content-type": "text/html", "content-encoding": "gzip" },
        body: compressed.subarray(0, Math.floor(compressed.length / 2))
    });
    assert.equal(result.title, "Large article");
    assert.equal(result.description, "Found in the head");
});

test("unsafe or oversized optional image responses degrade to text-only metadata", async () => {
    const imageResponses: FakeResponseOptions[] = [
        { headers: { "content-type": "image/png" }, body: Buffer.from("not-a-png") },
        {
            headers: {
                "content-type": "image/png",
                "content-length": String(URL_PREVIEW_MAX_IMAGE_BYTES + 1)
            },
            body: Buffer.alloc(0)
        },
        {
            headers: { "content-type": "image/svg+xml" },
            body: Buffer.from("<svg><script>bad()</script></svg>")
        }
    ];
    for (const imageResponse of imageResponses) {
        const proxy = urlPreviewProxyTestAdapter.create({
            resolver: publicResolver(),
            request: async target =>
                target.url.pathname === "/image"
                    ? fakeResponse(target, imageResponse)
                    : fakeResponse(target, {
                          headers: { "content-type": "text/html" },
                          body: Buffer.from(
                              '<meta property="og:title" content="Safe text"><meta property="og:image" content="/image">'
                          )
                      })
        });
        await proxy.service.start();
        try {
            const result = await proxy.preview("https://page.example.test/article", "source-a");
            assert.equal(result.title, "Safe text");
            assert.equal(result.imageDataUrl, null);
        } finally {
            await proxy.service.stop?.();
        }
    }
});

test("canonical-equivalent requests share one in-flight job but no completed result is retained", async () => {
    let sends = 0;
    let release!: () => void;
    let started!: () => void;
    const didStart = new Promise<void>(resolve => {
        started = resolve;
    });
    const hold = new Promise<void>(resolve => {
        release = resolve;
    });
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => {
            sends += 1;
            started();
            await hold;
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>Shared</title>")
            });
        }
    });
    await proxy.service.start();
    try {
        const first = proxy.preview("HTTPS://PAGE.EXAMPLE.TEST:443/article#first", "source-a");
        const duplicate = proxy.preview("https://page.example.test/article#second", "source-b");
        await didStart;
        assert.equal(first, duplicate);
        assert.equal(sends, 1);
        release();
        assert.deepEqual(await first, await duplicate);

        await proxy.preview("https://page.example.test/article", "source-a");
        assert.equal(sends, 2, "settled metadata and bytes are not retained by the server");
    } finally {
        release();
        await proxy.service.stop?.();
    }
});

test("the total deadline starts before concurrency-queue admission", async () => {
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>(resolve => {
        enteredGate = resolve;
    });
    const gateHold = new Promise<void>(resolve => {
        releaseGate = resolve;
    });
    let sends = 0;
    const proxy = urlPreviewProxyTestAdapter.create({
        gate: {
            async run<T>(operation: () => Promise<T>): Promise<T> {
                enteredGate();
                await gateHold;
                return operation();
            }
        },
        resolver: publicResolver(),
        request: async target => {
            sends += 1;
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>too late</title>")
            });
        },
        totalTimeoutMs: 20,
        hopTimeoutMs: 1_000
    });
    await proxy.service.start();
    try {
        const pending = proxy.preview("https://queued.example.test", "source-a");
        await gateEntered;
        await new Promise(resolve => setTimeout(resolve, 50));
        releaseGate();
        await assert.rejects(
            pending,
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        assert.equal(sends, 0, "work admitted after its total deadline cannot start DNS or transport");
    } finally {
        releaseGate();
        await proxy.service.stop?.();
    }
});

test("each hop has an independent deadline covering a stalled response body", async () => {
    let hopSignal: AbortSignal | undefined;
    let cancelled = false;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async (target, init) => {
            hopSignal = init.signal;
            const closed = Promise.resolve();
            return {
                ok: true,
                status: 200,
                url: target.url.href,
                peerAddress: target.addresses[0],
                closed,
                headers: { get: name => (name.toLowerCase() === "content-type" ? "text/html" : null) },
                body: {
                    getReader: () => ({
                        read: () =>
                            new Promise<never>((_resolve, reject) => {
                                const fail = () =>
                                    reject(Object.assign(new Error("stalled body aborted"), { name: "AbortError" }));
                                if (init.signal.aborted) fail();
                                else init.signal.addEventListener("abort", fail, { once: true });
                            }),
                        async cancel() {
                            cancelled = true;
                        }
                    }),
                    async cancel() {
                        cancelled = true;
                    }
                }
            } satisfies OutboundResponseLike;
        },
        totalTimeoutMs: 1_000,
        hopTimeoutMs: 20
    });
    await proxy.service.start();
    const startedAt = performance.now();
    try {
        await assert.rejects(
            proxy.preview("https://slow-body.example.test", "source-a"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        assert.equal(hopSignal?.aborted, true);
        assert.equal(cancelled, true);
        assert.ok(performance.now() - startedAt < 500, "the hop deadline must win before the total deadline");
    } finally {
        await proxy.service.stop?.();
    }
});

test("a delayed old-generation DNS result cannot send or mutate the restarted breaker", async () => {
    let releaseDns!: () => void;
    let enteredDns!: () => void;
    let returnedDns!: () => void;
    const dnsEntered = new Promise<void>(resolve => {
        enteredDns = resolve;
    });
    const dnsHold = new Promise<void>(resolve => {
        releaseDns = resolve;
    });
    const dnsReturned = new Promise<void>(resolve => {
        returnedDns = resolve;
    });
    let resolverCalls = 0;
    let requests = 0;
    const breakerGenerations: Array<{ acquisitions: number; successes: number; failures: number }> = [];
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: async () => {
            resolverCalls += 1;
            if (resolverCalls === 1) {
                enteredDns();
                await dnsHold;
                returnedDns();
            }
            return [{ address: PUBLIC_ADDRESS, family: 4 }];
        },
        request: async target => {
            requests += 1;
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>new generation</title>")
            });
        },
        circuitBreakerFactory: () => {
            const counters = { acquisitions: 0, successes: 0, failures: 0 };
            breakerGenerations.push(counters);
            return {
                tryAcquire() {
                    counters.acquisitions += 1;
                    return true;
                },
                recordSuccess() {
                    counters.successes += 1;
                },
                recordFailure() {
                    counters.failures += 1;
                }
            };
        },
        totalTimeoutMs: 30_000,
        hopTimeoutMs: 30_000
    });
    await proxy.service.start();
    const oldPending = proxy.preview("https://generation.example.test", "source-a");
    const oldRejected = assert.rejects(
        oldPending,
        (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
    );
    await dnsEntered;
    await proxy.service.stop?.();
    await oldRejected;
    await proxy.service.start();
    releaseDns();
    await dnsReturned;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(breakerGenerations.length, 2);
    assert.deepEqual(breakerGenerations[0], { acquisitions: 0, successes: 0, failures: 0 });
    assert.deepEqual(breakerGenerations[1], { acquisitions: 0, successes: 0, failures: 0 });
    assert.equal(requests, 0);

    const result = await proxy.preview("https://generation.example.test", "source-b");
    assert.equal(result.title, "new generation");
    assert.equal(requests, 1);
    assert.deepEqual(breakerGenerations[0], { acquisitions: 0, successes: 0, failures: 0 });
    assert.deepEqual(breakerGenerations[1], { acquisitions: 1, successes: 1, failures: 0 });
    await proxy.service.stop?.();
});

test("physical DNS capacity survives logical timeouts, rate windows, and lifecycle restart", async () => {
    let now = 0;
    let resolverCalls = 0;
    let physicallyActive = 0;
    let maxPhysicallyActive = 0;
    let requests = 0;
    const releases: Array<() => void> = [];
    const resolver = async () => {
        const call = resolverCalls;
        resolverCalls += 1;
        physicallyActive += 1;
        maxPhysicallyActive = Math.max(maxPhysicallyActive, physicallyActive);
        if (call < 2) {
            await new Promise<void>(resolve => releases.push(resolve));
        }
        physicallyActive -= 1;
        return [{ address: PUBLIC_ADDRESS, family: 4 }];
    };
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver,
        request: async target => {
            requests += 1;
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>capacity returned</title>")
            });
        },
        dnsResolutionGate: new UrlPreviewDnsResolutionGate(2),
        rateLimiter: new UrlPreviewRateLimiter({
            maxPerSource: 1,
            maxGlobally: 2,
            windowMs: 10,
            maxSources: 8,
            now: () => now
        }),
        totalTimeoutMs: 20,
        hopTimeoutMs: 20
    });
    await proxy.service.start();
    try {
        const firstRejected = assert.rejects(
            proxy.preview("https://dns-one.example.test", "source-one"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        const secondRejected = assert.rejects(
            proxy.preview("https://dns-two.example.test", "source-two"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        while (resolverCalls < 2) await new Promise(resolve => setImmediate(resolve));
        await Promise.all([firstRejected, secondRejected]);
        assert.equal(physicallyActive, 2, "logical timeout must not release physical DNS ownership");

        now = 20;
        await proxy.service.stop?.();
        await proxy.service.start();
        await assert.rejects(
            proxy.preview("https://dns-blocked-after-restart.example.test", "source-three"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        assert.equal(resolverCalls, 2, "a fresh lifecycle and rate window cannot exceed the physical cap");
        assert.equal(requests, 0);

        releases.shift()?.();
        while (physicallyActive === 2) await new Promise(resolve => setImmediate(resolve));
        now = 40;
        const result = await proxy.preview("https://dns-capacity-returned.example.test", "source-four");
        assert.equal(result.title, "capacity returned");
        assert.equal(resolverCalls, 3);
        assert.equal(requests, 1);
        assert.equal(maxPhysicallyActive, 2);
    } finally {
        for (const release of releases) release();
        await new Promise(resolve => setImmediate(resolve));
        await proxy.service.stop?.();
    }
});

test("repeated throttling and server failures open the circuit before a fourth send", async () => {
    for (const status of [429, 503]) {
        let sends = 0;
        const proxy = urlPreviewProxyTestAdapter.create({
            resolver: publicResolver(),
            request: async target => {
                sends += 1;
                return fakeResponse(target, { status });
            }
        });
        await proxy.service.start();
        try {
            const url = `https://status-${status}.example.test`;
            for (let attempt = 0; attempt < 4; attempt += 1) {
                await assert.rejects(
                    proxy.preview(url, `source-${attempt}`),
                    (error: unknown) =>
                        error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
                );
            }
            assert.equal(sends, 3, `status ${status} must count toward the circuit threshold`);
        } finally {
            await proxy.service.stop?.();
        }
    }
});

test("a timed-out half-open probe releases the probe and counts a generation-local failure", async () => {
    let now = 0;
    const breaker = new OutboundCircuitBreaker({
        failureThreshold: 1,
        cooldownMs: 100,
        failureWindowMs: 1_000,
        maxEntries: 8,
        now: () => now
    });
    let sends = 0;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        circuitBreakerFactory: () => breaker,
        request: async (target, init) => {
            sends += 1;
            if (sends === 1) return fakeResponse(target, { status: 503 });
            if (sends === 2) {
                await new Promise<void>((_resolve, reject) => {
                    const fail = () => reject(Object.assign(new Error("probe aborted"), { name: "AbortError" }));
                    if (init.signal.aborted) fail();
                    else init.signal.addEventListener("abort", fail, { once: true });
                });
            }
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from("<title>recovered</title>")
            });
        },
        totalTimeoutMs: 1_000,
        hopTimeoutMs: 20
    });
    await proxy.service.start();
    try {
        const url = "https://half-open.example.test";
        await assert.rejects(proxy.preview(url, "source-one"), UrlPreviewProxyError);
        now = 100;
        await assert.rejects(
            proxy.preview(url, "source-two"),
            (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
        );
        now = 200;
        const recovered = await proxy.preview(url, "source-three");
        assert.equal(recovered.title, "recovered");
        assert.equal(sends, 3, "the cancelled half-open attempt cannot leave probeInFlight stuck");
    } finally {
        await proxy.service.stop?.();
    }
});

test("post-download charset and parse failures accumulate in the circuit breaker", async () => {
    const invalidPages = [
        {
            headers: { "content-type": "text/html; charset=iso-8859-1" },
            body: Buffer.from("<title>unsupported encoding</title>")
        },
        {
            headers: { "content-type": "text/html" },
            // One tag with 65 attributes, one over the per-tag limit.
            body: Buffer.from(`<div ${Array.from({ length: 65 }, (_, index) => `a${index}="x"`).join(" ")}>`)
        }
    ];
    for (const [caseIndex, invalidPage] of invalidPages.entries()) {
        let sends = 0;
        const proxy = urlPreviewProxyTestAdapter.create({
            resolver: publicResolver(),
            request: async target => {
                sends += 1;
                return fakeResponse(target, invalidPage);
            }
        });
        await proxy.service.start();
        try {
            const url = `https://invalid-html-${caseIndex}.example.test`;
            for (let attempt = 0; attempt < 3; attempt += 1) {
                await assert.rejects(proxy.preview(url, `source-${attempt}`), UrlPreviewProxyError);
            }
            await assert.rejects(
                proxy.preview(url, "source-final"),
                (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
            );
            assert.equal(sends, 3, "the fourth attempt is rejected by the opened breaker before transport");
        } finally {
            await proxy.service.stop?.();
        }
    }
});

test("post-download image decode failures accumulate before optional fallback", async () => {
    let imageSends = 0;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => {
            if (target.url.pathname === "/image") {
                imageSends += 1;
                return fakeResponse(target, {
                    headers: { "content-type": "image/png" },
                    body: Buffer.from("not-a-png")
                });
            }
            return fakeResponse(target, {
                headers: { "content-type": "text/html" },
                body: Buffer.from('<title>text survives</title><meta property="og:image" content="/image">')
            });
        }
    });
    await proxy.service.start();
    try {
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const result = await proxy.preview("https://bad-image.example.test/article", `source-${attempt}`);
            assert.equal(result.title, "text survives");
            assert.equal(result.imageDataUrl, null);
        }
        assert.equal(imageSends, 3, "the fourth optional image is rejected by its opened breaker");
    } finally {
        await proxy.service.stop?.();
    }
});

test("stop aborts accepted work and permanently suppresses that generation's late result", async () => {
    let observedSignal: AbortSignal | undefined;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async (_target, init) => {
            observedSignal = init.signal;
            await new Promise<void>((_resolve, reject) => {
                init.signal.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error("private abort detail"), { name: "AbortError" })),
                    { once: true }
                );
            });
            throw new Error("unreachable");
        }
    });
    await proxy.service.start();
    const pending = proxy.preview("https://page.example.test", "source-a");
    while (!observedSignal) await new Promise(resolve => setImmediate(resolve));
    const stopping = proxy.service.stop?.();
    await assert.rejects(
        pending,
        (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_unavailable"
    );
    await stopping;
    assert.equal(observedSignal.aborted, true);
});

test("rate limiter bounds each source, aggregate work, retained keys, and rollback windows", () => {
    let now = 1_000;
    const limiter = new UrlPreviewRateLimiter({
        maxPerSource: 2,
        maxGlobally: 4,
        maxSources: 1,
        windowMs: 100,
        now: () => now
    });
    assert.equal(limiter.tryConsume("a"), true);
    assert.equal(limiter.tryConsume("a"), true);
    assert.equal(limiter.tryConsume("a"), false);
    assert.equal(limiter.tryConsume("b"), true);
    assert.equal(limiter.tryConsume("c"), true);
    assert.equal(limiter.tryConsume("d"), false, "global cap cannot be escaped by source rotation");
    now = 900;
    assert.equal(limiter.tryConsume("a"), true, "clock rollback starts one bounded fresh window");
});

test("non-standard ports, URL credentials, and HTTPS downgrades fail closed", async () => {
    let sends = 0;
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: publicResolver(),
        request: async target => {
            sends += 1;
            return fakeResponse(target, {
                status: 302,
                headers: { location: "http://public.example.test/final" }
            });
        }
    });
    await proxy.service.start();
    try {
        for (const url of [
            "https://example.test:8443/path",
            "https://user:password@example.test/path",
            "https://example.test:443/path"
        ]) {
            await assert.rejects(
                proxy.preview(url, `source-${url.length}`),
                (error: unknown) => error instanceof UrlPreviewProxyError && error.type === "url_preview_blocked"
            );
        }
        assert.equal(sends, 1, "only the syntactically valid target reaches the manual redirect response");
    } finally {
        await proxy.service.stop?.();
    }
});

test("the test requester seam is not referenced by production modules", () => {
    // Scan src with plain Node: the test suite must not need ripgrep, which a normal Mac does not have.
    const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
    const filesNamingTheSeam = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
        .filter(name => name.endsWith(".ts"))
        .filter(name => readFileSync(path.join(sourceRoot, name), "utf8").includes("urlPreviewProxyTestAdapter"))
        .map(name => `src/${name}`)
        .sort();
    assert.deepEqual(filesNamingTheSeam, ["src/networking/urlPreviewProxy.ts"]);
});

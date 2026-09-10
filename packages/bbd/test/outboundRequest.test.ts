import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createSecureContext, getCACertificates, setDefaultCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { isPublicHttpsUrl as isSharedPublicHttpsUrl } from "@bluebubbles/admin-contract";
import {
    OutboundCircuitBreaker,
    OutboundConcurrencyGate,
    OutboundRequestError,
    assertOutboundResponseTarget,
    createPinnedLookup,
    discardOutboundResponse,
    endpointLogLabel,
    isPublicHttpUrl,
    isPublicHttpsUrl,
    isPublicIpAddress,
    pinnedOutboundRequest,
    outboundRequestTestAdapter,
    readBoundedResponseText,
    validateOutboundTarget,
    withOutboundTimeout,
    type OutboundResolver
} from "../src/networking/outboundRequest";

const publicResolver: OutboundResolver = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700:4700::1111", family: 6 }
];

async function within<T>(promise: Promise<T>, milliseconds = 1_000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("test deadline exceeded")), milliseconds);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function typescriptFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const resolved = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...typescriptFiles(resolved));
        else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(resolved);
    }
    return files;
}

test("public-address classification rejects reserved IPv4 and IPv6 ranges", () => {
    for (const address of [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.168.1.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::ffff:127.0.0.1",
        "64:ff9b::7f00:1",
        "100::1",
        "2001::1",
        "2001:db8::1",
        "2002:7f00:1::",
        "2620:4f:8000::1",
        "3ffe::1",
        "3fff::1",
        "4000::1",
        "5f00::1",
        "fc00::1",
        "fd00::1",
        "fe80::1",
        "fec0::1",
        "ff02::1"
    ]) {
        assert.equal(isPublicIpAddress(address), false, `${address} must be rejected`);
    }
    for (const address of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) {
        assert.equal(isPublicIpAddress(address), true, `${address} should be public unicast`);
    }
});

test("URL guards reject userinfo, encoded private IP forms, local names, and non-HTTPS sinks", () => {
    for (const url of [
        "https://user:pass@hooks.example.com/path",
        "https://user%40example.com@hooks.example.com/path",
        "https://2130706433/path",
        "https://0x7f000001/path",
        "https://0177.0.0.1/path",
        "https://localhost./path",
        "https://service.local./path",
        "file:///etc/passwd"
    ]) {
        assert.equal(isPublicHttpsUrl(url), false, `${url} must be rejected`);
    }
    assert.equal(isPublicHttpUrl("http://93.184.216.34/hook"), true);
    assert.equal(isPublicHttpsUrl("http://93.184.216.34/hook"), false);
    assert.equal(isPublicHttpsUrl("https://hooks.example.com/hook"), true);
});

test("shared public HTTPS policy matches every current literal range and adjacent public address", () => {
    const blocked = [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.31.196.1",
        "192.52.193.1",
        "192.88.99.1",
        "192.168.1.1",
        "192.175.48.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::ffff:127.0.0.1",
        "64:ff9b::1",
        "64:ff9b:1::1",
        "100::1",
        "1fff::1",
        "2001::1",
        "2001:db8::1",
        "2002::1",
        "2620:4f:8000::1",
        "3ffe::1",
        "3fff::1",
        "4000::1",
        "5f00::1",
        "fc00::1",
        "fe80::1",
        "fec0::1",
        "ff00::1"
    ];
    const publicAdjacent = [
        "1.0.0.1",
        "9.255.255.255",
        "11.0.0.1",
        "100.63.255.255",
        "100.128.0.0",
        "126.255.255.255",
        "128.0.0.1",
        "169.253.255.255",
        "169.255.0.0",
        "172.15.255.255",
        "172.32.0.0",
        "191.255.255.255",
        "192.0.1.1",
        "192.0.3.1",
        "192.31.195.255",
        "192.31.197.0",
        "192.52.192.255",
        "192.52.194.0",
        "192.88.98.255",
        "192.88.100.0",
        "192.167.255.255",
        "192.169.0.0",
        "192.175.47.255",
        "192.175.49.0",
        "198.17.255.255",
        "198.20.0.0",
        "198.51.99.255",
        "198.51.101.0",
        "203.0.112.255",
        "203.0.114.0",
        "223.255.255.255",
        "2000::1",
        "2001:200::1",
        "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff",
        "2001:db9::1",
        "2001:ffff::1",
        "2003::1",
        "2620:4f:7fff:ffff:ffff:ffff:ffff:ffff",
        "2620:4f:8001::1",
        "3ffd:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        "3fff:1000::1",
        "2606:4700:4700::1111"
    ];
    const asUrl = (address: string): string =>
        address.includes(":") ? `https://[${address}]/hook` : `https://${address}/hook`;

    for (const address of blocked) {
        assert.equal(isPublicIpAddress(address), false, `${address} remains non-public`);
        assert.equal(isPublicHttpsUrl(asUrl(address)), false, `${address} remains blocked by the server guard`);
        assert.equal(isSharedPublicHttpsUrl(asUrl(address)), false, `${address} remains blocked by the shared guard`);
    }
    for (const address of publicAdjacent) {
        assert.equal(isPublicIpAddress(address), true, `${address} remains public`);
        assert.equal(isPublicHttpsUrl(asUrl(address)), true, `${address} remains accepted by the server guard`);
        assert.equal(isSharedPublicHttpsUrl(asUrl(address)), true, `${address} remains accepted by the shared guard`);
    }
});

test("shared public HTTPS policy preserves raw WHATWG behavior and matches send-time parsing", async () => {
    const accepted = [
        "https://example.com/path",
        "https://@example.com/path",
        "https://:@example.com/path",
        " https://EXAMPLE.com:443/path?query=value#fragment ",
        "\nhttps://example.com/path\t",
        "https://exa\tmple.com/path",
        "https://local/path",
        "https://local./path",
        "https://other-single-label/path",
        "https://host_name/path",
        "https://bücher.example/path",
        "https://example.com.../path",
        "https://0x08080808/path",
        "https://[2606:4700:4700::1111]:8443/path?query=value#fragment"
    ];
    const rejected = [
        "",
        "not a URL",
        "http://example.com/path",
        "file:///tmp/private",
        "https://user@example.com/path",
        "https://:password@example.com/path",
        "https://user:password@example.com/path",
        "https://localhost/path",
        "https://localhost./path",
        "https://service.localhost/path",
        "https://service.local/path",
        "https://2130706433/path",
        "https://0177.0.0.1/path",
        "https://[::1]/path",
        "https://[4000::1]/path",
        "https://exa\0mple.com/path"
    ];

    for (const value of [...accepted, ...rejected]) {
        const expected = isPublicHttpsUrl(value);
        assert.equal(isSharedPublicHttpsUrl(value), expected, `shared/server parity for ${JSON.stringify(value)}`);
        let resolverCalls = 0;
        const validated = await validateOutboundTarget(value, {
            resolver: async () => {
                resolverCalls += 1;
                return [{ address: "93.184.216.34", family: 4 }];
            }
        }).then(() => true, () => false);
        assert.equal(validated, expected, `shared/send-time parse parity for ${JSON.stringify(value)}`);
        if (!expected) assert.equal(resolverCalls, 0, "invalid targets fail before DNS");
    }

    const raw = " \nhttps://@EXAMPLE.com...:443/a%2Fb?value=%7E#fragment\t ";
    const parsed = new URL(raw);
    parsed.hash = "";
    const target = await validateOutboundTarget(raw, {
        resolver: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    assert.equal(isSharedPublicHttpsUrl(raw), true);
    assert.equal(isSharedPublicHttpsUrl(new URL(raw).href), true);
    assert.equal(target.url.href, parsed.href, "send-time parsing canonicalizes without changing guard acceptance");
});

test("send-time validation rejects mixed DNS answers and accepts an all-public set", async () => {
    const mixed: OutboundResolver = async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }
    ];
    await assert.rejects(
        () => validateOutboundTarget("https://hooks.example.com/path", { resolver: mixed }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "NON_PUBLIC_ADDRESS"
    );

    const target = await validateOutboundTarget("https://hooks.example.com/path#ignored", {
        resolver: publicResolver
    });
    assert.equal(target.url.href, "https://hooks.example.com/path");
    assert.equal(target.addresses.length, 2);
});

test("response peer metadata is required and must match a public DNS answer", async () => {
    const target = await validateOutboundTarget("https://hooks.example.com/path", { resolver: publicResolver });
    assert.doesNotThrow(() => assertOutboundResponseTarget({ ok: true, status: 200, peerAddress: "93.184.216.34" }, target));
    assert.throws(
        () => assertOutboundResponseTarget({ ok: true, status: 200, peerAddress: "127.0.0.1" }, target),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "PEER_ADDRESS_MISMATCH"
    );
    assert.throws(
        () => assertOutboundResponseTarget({ ok: true, status: 200, url: "https://other.example/" }, target),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "UNEXPECTED_REDIRECT"
    );
    assert.throws(
        () => assertOutboundResponseTarget({ ok: true, status: 200 }, target),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "PEER_ADDRESS_MISMATCH"
    );
});

test("the pinned lookup uses only the immutable validation snapshot", async () => {
    let resolutions = 0;
    const target = await validateOutboundTarget("https://hooks.example.com/path", {
        resolver: async () => {
            resolutions += 1;
            return [{ address: resolutions === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
        }
    });
    const lookup = createPinnedLookup(target);
    const answers = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        lookup("hooks.example.com", { all: true }, (error, result) => {
            if (error) reject(error);
            else if (Array.isArray(result)) resolve(result);
            else reject(new Error("pinned lookup unexpectedly returned one address"));
        });
    });

    assert.deepEqual(answers, [{ address: "93.184.216.34", family: 4 }]);
    assert.equal(resolutions, 1, "the connection lookup must not consult DNS a second time");
});

test("the real connector sends zero HTTP bytes when the connected peer is private", async () => {
    let bytesReceived = 0;
    let requestsReceived = 0;
    const server = createServer((_request, response) => {
        requestsReceived += 1;
        response.end("unexpected");
    });
    server.on("connection", socket => {
        socket.on("data", chunk => {
            bytesReceived += chunk.length;
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const controller = new AbortController();
        await assert.rejects(
            () => pinnedOutboundRequest(
                {
                    url: new URL(`http://peer.example:${address.port}/must-not-leak`),
                    addresses: ["127.0.0.1"]
                },
                {
                    method: "POST",
                    headers: { "X-Secret": "must-not-leak" },
                    body: "must-not-leak",
                    redirect: "manual",
                    signal: controller.signal
                }
            ),
            (error: unknown) => error instanceof OutboundRequestError && error.code === "PEER_ADDRESS_MISMATCH"
        );
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(bytesReceived, 0, "neither headers nor body may be flushed before peer validation");
        assert.equal(requestsReceived, 0);
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("pinned HTTPS rejects a private TCP peer before sending a TLS ClientHello", async () => {
    let bytesReceived = 0;
    const server = createTcpServer(socket => {
        socket.on("data", chunk => {
            bytesReceived += chunk.length;
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const controller = new AbortController();
        await assert.rejects(
            () => pinnedOutboundRequest(
                {
                    url: new URL(`https://peer.example:${address.port}/must-not-leak`),
                    addresses: ["127.0.0.1"]
                },
                {
                    method: "POST",
                    headers: { "X-Secret": "must-not-leak" },
                    body: "must-not-leak",
                    redirect: "manual",
                    signal: controller.signal
                }
            ),
            (error: unknown) => error instanceof OutboundRequestError && error.code === "PEER_ADDRESS_MISMATCH"
        );
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(bytesReceived, 0, "peer validation happens before TLS or HTTP sends any bytes");
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("the complete pinned HTTPS path preserves SNI/Host and verifies certificate hostname", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-pinned-tls-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    try {
        try {
            execFileSync(
                "openssl",
                [
                    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=peer.example"
                ],
                { stdio: "ignore" }
            );
        } catch {
            t.skip("openssl is unavailable");
            return;
        }

        const key = fs.readFileSync(keyPath, "utf8");
        const cert = fs.readFileSync(certPath, "utf8");
        const originalCertificates = getCACertificates("default");
        setDefaultCACertificates([...originalCertificates, cert]);

        let server: ReturnType<typeof createHttpsServer> | undefined;
        try {
            const observedServernames: string[] = [];
            let requestsReceived = 0;
            let receivedHost: string | undefined;
            const secureContext = createSecureContext({ key, cert });
            const activeServer = createHttpsServer({
                key,
                cert,
                SNICallback(servername, callback) {
                    observedServernames.push(servername);
                    callback(null, secureContext);
                }
            }, (request, response) => {
                requestsReceived += 1;
                receivedHost = request.headers.host;
                response.end("accepted");
            });
            server = activeServer;
            await new Promise<void>((resolve, reject) => {
                activeServer.once("error", reject);
                activeServer.listen(0, "127.0.0.1", resolve);
            });
            const address = activeServer.address();
            assert.ok(address && typeof address !== "string");

            const pinnedRequest = outboundRequestTestAdapter.createLoopbackPinnedRequest();
            const accepted = await pinnedRequest(
                { url: new URL(`https://peer.example:${address.port}/send`), addresses: ["127.0.0.1"] },
                {
                    method: "POST",
                    headers: { Host: "attacker.invalid" },
                    body: "secret",
                    redirect: "manual",
                    signal: new AbortController().signal
                }
            );
            assert.equal(await readBoundedResponseText(accepted, 32), "accepted");
            assert.equal(accepted.peerAddress, "127.0.0.1");
            await assert.rejects(
                () => pinnedRequest(
                    { url: new URL(`https://other.example:${address.port}/send`), addresses: ["127.0.0.1"] },
                    {
                        method: "POST",
                        headers: {},
                        body: "must-not-send",
                        redirect: "manual",
                        signal: new AbortController().signal
                    }
                ),
                (error: unknown) => (error as NodeJS.ErrnoException).code === "ERR_TLS_CERT_ALTNAME_INVALID"
            );
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.deepEqual(
                observedServernames,
                ["peer.example", "other.example"],
                "SNI uses the requested hostname, not the connected IP"
            );
            assert.equal(receivedHost, `peer.example:${address.port}`);
            assert.equal(requestsReceived, 1, "the wrong-host certificate sends no HTTP request");
        } finally {
            try {
                if (server?.listening) {
                    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
                }
            } finally {
                setDefaultCACertificates(originalCertificates);
            }
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the pinned HTTP transport preserves Host and reports the connected peer", async () => {
    let receivedHost: string | undefined;
    let receivedBody = "";
    const server = createServer((request, response) => {
        receivedHost = request.headers.host;
        request.setEncoding("utf8");
        request.on("data", chunk => {
            receivedBody += chunk;
        });
        request.on("end", () => response.end("accepted"));
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const request = outboundRequestTestAdapter.createLoopbackPinnedRequest();
        const controller = new AbortController();
        const response = await request(
            { url: new URL(`http://hook.example:${address.port}/deliver`), addresses: ["127.0.0.1"] },
            {
                method: "POST",
                headers: { Host: "attacker.invalid", "Content-Length": "999" },
                body: "payload",
                redirect: "manual",
                signal: controller.signal
            }
        );
        assert.equal(await readBoundedResponseText(response, 32), "accepted");
        assert.equal(response.peerAddress, "127.0.0.1");
        assert.equal(receivedHost, `hook.example:${address.port}`);
        assert.equal(receivedBody, "payload", "transport-owned Content-Length matches the actual body");
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("the loopback transport adapter is referenced only by its integration-test module", () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const references = typescriptFiles(packageRoot)
        .filter(file => fs.readFileSync(file, "utf8").includes("outboundRequestTestAdapter"))
        .map(file => path.relative(packageRoot, file))
        .sort();
    assert.deepEqual(references, ["src/networking/outboundRequest.ts", "test/outboundRequest.test.ts"]);
    assert.doesNotMatch(fs.readFileSync(path.join(packageRoot, "src/index.ts"), "utf8"), /networking\/outboundRequest/);
});

test("the real pinned HTTP transport returns 3xx without following Location", async () => {
    let redirectRequests = 0;
    let followedRequests = 0;
    const server = createServer((request, response) => {
        if (request.url === "/start") {
            redirectRequests += 1;
            response.writeHead(302, { Location: "/followed" });
            response.end();
            return;
        }
        followedRequests += 1;
        response.end("must not be reached");
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const request = outboundRequestTestAdapter.createLoopbackPinnedRequest();
        const response = await request(
            { url: new URL(`http://redirect.example:${address.port}/start`), addresses: ["127.0.0.1"] },
            {
                method: "POST",
                headers: {},
                body: "secret",
                redirect: "manual",
                signal: new AbortController().signal
            }
        );
        assert.equal(response.status, 302);
        await discardOutboundResponse(response);
        assert.equal(redirectRequests, 1);
        assert.equal(followedRequests, 0);
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("a real oversized response is cancelled and closes its socket at the body cap", async () => {
    let resolveSocketClosed!: () => void;
    const socketClosed = new Promise<void>(resolve => {
        resolveSocketClosed = resolve;
    });
    const server = createServer((_request, response) => {
        response.writeHead(500);
        response.write("response-is-too-large");
    });
    server.on("connection", socket => socket.once("close", resolveSocketClosed));
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const request = outboundRequestTestAdapter.createLoopbackPinnedRequest();
        const response = await request(
            { url: new URL(`http://body.example:${address.port}/large`), addresses: ["127.0.0.1"] },
            {
                method: "POST",
                headers: {},
                body: "request",
                redirect: "manual",
                signal: new AbortController().signal
            }
        );
        await assert.rejects(
            () => readBoundedResponseText(response, 4),
            (error: unknown) => error instanceof OutboundRequestError && error.code === "RESPONSE_TOO_LARGE"
        );
        await within(socketClosed);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("slow pinned requests tear down sockets before their concurrency admission is released", async () => {
    let requestsReceived = 0;
    let maxActiveSockets = 0;
    let activeClientTransports = 0;
    let maxActiveClientTransports = 0;
    let clientSocketsClosed = 0;
    const activeSockets = new Set<import("node:net").Socket>();
    let resolveAllRemoteSocketsClosed!: () => void;
    const allRemoteSocketsClosed = new Promise<void>(resolve => {
        resolveAllRemoteSocketsClosed = resolve;
    });
    const server = createServer((_request, response) => {
        requestsReceived += 1;
        response.writeHead(500);
        response.flushHeaders();
        response.write("partial-response");
        // Intentionally never finish the body; the client deadline must tear this down.
    });
    server.on("connection", socket => {
        activeSockets.add(socket);
        maxActiveSockets = Math.max(maxActiveSockets, activeSockets.size);
        socket.once("close", () => {
            activeSockets.delete(socket);
            if (requestsReceived === 3 && activeSockets.size === 0) resolveAllRemoteSocketsClosed();
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const request = outboundRequestTestAdapter.createLoopbackPinnedRequest();
        const gate = new OutboundConcurrencyGate(1, 0);
        const target = {
            url: new URL(`http://slow.example:${address.port}/wait`),
            addresses: ["127.0.0.1"]
        };
        for (let attempt = 0; attempt < 3; attempt++) {
            await assert.rejects(
                () => gate.run(() => withOutboundTimeout(1_000, async signal => {
                    const response = await request(target, {
                        method: "POST",
                        headers: {},
                        body: "secret",
                        redirect: "manual",
                        signal
                    });
                    activeClientTransports += 1;
                    maxActiveClientTransports = Math.max(maxActiveClientTransports, activeClientTransports);
                    void response.closed!.then(() => {
                        activeClientTransports -= 1;
                        clientSocketsClosed += 1;
                    });
                    return readBoundedResponseText(response, 1_024);
                })),
                (error: unknown) => error instanceof OutboundRequestError && error.code === "TIMEOUT"
            );
            assert.equal(activeClientTransports, 0, "the local socket closes before gate.run resolves");
            assert.equal(clientSocketsClosed, attempt + 1);
        }
        await within(allRemoteSocketsClosed);
        assert.equal(requestsReceived, 3);
        assert.equal(maxActiveClientTransports, 1, "retries never overlap live client transports");
        assert.ok(maxActiveSockets >= 1, "the real server observed the repeated connections");
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test("response reads stop at the byte cap and cancel the stream", async () => {
    let reads = 0;
    let cancelled = false;
    const response = {
        ok: false,
        status: 500,
        body: {
            cancel: async () => {
                cancelled = true;
            },
            getReader: () => ({
                read: async () => {
                    reads += 1;
                    return reads === 1
                        ? { done: false, value: Buffer.from("12345") }
                        : { done: false, value: Buffer.from("67890") };
                },
                cancel: async () => {
                    cancelled = true;
                }
            })
        }
    };
    await assert.rejects(
        () => readBoundedResponseText(response, 8),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "RESPONSE_TOO_LARGE"
    );
    assert.equal(reads, 2);
    assert.equal(cancelled, true);
});

test("response reads reject no-progress and excessively fragmented streams", async () => {
    let reads = 0;
    let cancelled = false;
    const response = {
        ok: true,
        status: 200,
        body: {
            cancel: async () => {
                cancelled = true;
            },
            getReader: () => ({
                read: async () => {
                    reads += 1;
                    return { done: false as const, value: new Uint8Array(0) };
                },
                cancel: async () => {
                    cancelled = true;
                }
            })
        }
    };

    await assert.rejects(
        () => readBoundedResponseText(response, 1),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "RESPONSE_READ_FAILED"
    );
    assert.equal(reads, 1);
    assert.equal(cancelled, true);

    reads = 0;
    cancelled = false;
    const fragmented = {
        ...response,
        body: {
            ...response.body,
            getReader: () => ({
                read: async () => {
                    reads += 1;
                    return { done: false as const, value: new Uint8Array([1]) };
                },
                cancel: async () => {
                    cancelled = true;
                }
            })
        }
    };
    await assert.rejects(
        () => readBoundedResponseText(fragmented, 64 * 1_024),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "RESPONSE_READ_FAILED"
    );
    assert.equal(reads, 4_097);
    assert.equal(cancelled, true);
});

test("the concurrency gate bounds active and queued work", async () => {
    const gate = new OutboundConcurrencyGate(1, 1);
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
        releaseFirst = resolve;
    });
    const run = (block = false) => gate.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (block) await firstBlocked;
        active -= 1;
    });

    const first = run(true);
    const second = run();
    await assert.rejects(
        () => run(),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CONCURRENCY_LIMIT"
    );
    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(maxActive, 1);
});

test("the circuit breaker is bounded and admits exactly one half-open probe", () => {
    let now = 0;
    const breaker = new OutboundCircuitBreaker({
        failureThreshold: 2,
        cooldownMs: 100,
        failureWindowMs: 100,
        maxEntries: 2,
        now: () => now
    });

    assert.equal(breaker.tryAcquire("endpoint-a"), true);
    breaker.recordFailure("endpoint-a");
    assert.equal(breaker.tryAcquire("endpoint-a"), true);
    breaker.recordFailure("endpoint-a");
    assert.equal(breaker.tryAcquire("endpoint-a"), false, "threshold opens the circuit");

    now = 100;
    assert.equal(breaker.tryAcquire("endpoint-a"), true, "cooldown admits one probe");
    assert.equal(breaker.tryAcquire("endpoint-a"), false, "a concurrent second probe stays blocked");
    breaker.recordFailure("endpoint-a");
    assert.equal(breaker.tryAcquire("endpoint-a"), false, "a failed probe reopens the circuit");

    now = 200;
    assert.equal(breaker.tryAcquire("endpoint-a"), true);
    breaker.recordSuccess("endpoint-a");
    assert.equal(breaker.tryAcquire("endpoint-a"), true, "a successful probe closes the circuit");

    breaker.recordFailure("expiring");
    now = 301;
    assert.equal(breaker.tryAcquire("expiring"), true, "sub-threshold failure state expires");

    const bounded = new OutboundCircuitBreaker({ failureThreshold: 1, maxEntries: 1, now: () => now });
    bounded.recordFailure("oldest");
    bounded.recordFailure("newest");
    assert.equal(bounded.tryAcquire("oldest"), true, "the oldest endpoint state is evicted at the cap");
    assert.equal(bounded.tryAcquire("newest"), false);
});

test("wall-clock timeout aborts a stalled operation with a safe code", async () => {
    let observedAbort = false;
    await assert.rejects(
        () => withOutboundTimeout(5, signal => new Promise<void>(() => {
            signal.addEventListener("abort", () => {
                observedAbort = true;
            });
        })),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "TIMEOUT"
    );
    assert.equal(observedAbort, true);
});

test("endpoint log labels omit path, query, fragment, and userinfo", () => {
    const raw = "https://user:password@hooks.example.com:8443/private/token?secret=yes#fragment";
    const label = endpointLogLabel(raw);
    assert.equal(label.origin, "https://hooks.example.com:8443");
    assert.match(label.id, /^[0-9a-f]{12}$/);
    assert.doesNotMatch(`${label.id} ${label.origin}`, /user|password|private|token|secret|fragment/);
    assert.equal(
        endpointLogLabel("https://hooks.example.com/path#one").id,
        endpointLogLabel("https://hooks.example.com/path#two").id,
        "URL fragments cannot split one endpoint across circuit-breaker keys"
    );
});

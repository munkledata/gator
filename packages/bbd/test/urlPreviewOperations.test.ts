import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { generateOpenApi } from "../src/api/openapi";
import {
    UrlPreviewInputSchema,
    UrlPreviewResultSchema,
    buildUrlPreviewOperations
} from "../src/api/operations/urlPreviewOperations";
import { OperationRegistry } from "../src/api/registry";
import { stopBackendExternalAdmission } from "../src/bootstrap/stopBackendExternalAdmission";
import { createConsoleLogger } from "../src/core/logger";
import type { Service } from "../src/core/lifecycle";
import {
    URL_PREVIEW_MAX_IMAGE_BYTES,
    URL_PREVIEW_MAX_IMAGE_DATA_URL_LENGTH,
    UrlPreviewProxyError,
    urlPreviewProxyTestAdapter,
    type UrlPreviewResult
} from "../src/networking/urlPreviewProxy";

const logger = createConsoleLogger("url-preview-operation-test", { level: "fatal" });
const VALID_PNG_DATA_URL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg==";
const result: UrlPreviewResult = {
    url: "https://example.com/final",
    title: "Example",
    description: "Description",
    siteName: "Example Site",
    imageDataUrl: VALID_PNG_DATA_URL
};

test("URL preview operation owns one strict authenticated REST contract", async () => {
    const calls: Array<{ url: string; sourceKey: string }> = [];
    const [operation] = buildUrlPreviewOperations({
        proxy: {
            async preview(url, sourceKey) {
                calls.push({ url, sourceKey });
                return result;
            }
        }
    });
    assert.ok(operation);
    assert.equal(operation.name, "url-preview");
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/url-preview");
    assert.equal(operation.restOnly, true);
    assert.equal(operation.auth, true);
    assert.deepEqual(operation.deviceScopes, ["messages:read"]);
    assert.equal(operation.input, UrlPreviewInputSchema);
    assert.equal(operation.outputSchema, UrlPreviewResultSchema);
    assert.deepEqual(
        operation.errors?.map(error => [error.status, error.type, error.retryable]),
        [
            [400, "url_preview_blocked", false],
            [413, "url_preview_too_large", false],
            [503, "url_preview_unavailable", true]
        ]
    );

    const response = await executeOperation(
        operation,
        { input: { url: "https://example.com/start" }, credential: "password", rateLimitKey: "203.0.113.8" },
        { logger },
        { password: "password" }
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, result);
    assert.deepEqual(calls, [{ url: "https://example.com/start", sourceKey: "203.0.113.8" }]);
});

test("invalid input and output fail closed before private or remote values are published", async () => {
    let calls = 0;
    const [operation] = buildUrlPreviewOperations({
        proxy: {
            async preview() {
                calls += 1;
                return { ...result, imageDataUrl: "https://remote.example/image.png" };
            }
        }
    });
    assert.ok(operation);

    for (const input of [
        {},
        { url: "" },
        { url: " https://example.com" },
        { url: "https://example.com", extra: "PRIVATE_INPUT_CANARY" },
        { url: "x".repeat(2_049) }
    ]) {
        const response: { status: number } = await executeOperation(
            operation,
            { input, credential: "password" },
            { logger },
            { password: "password" }
        );
        assert.equal(response.status, 400);
    }
    assert.equal(calls, 0);

    const badOutput = await executeOperation(
        operation,
        { input: { url: "https://example.com" }, credential: "password" },
        { logger },
        { password: "password" }
    );
    assert.equal(badOutput.status, 500);
    assert.equal(badOutput.error?.type, "contract_violation");
    assert.doesNotMatch(JSON.stringify(badOutput), /remote\.example/);
});

test("embedded image output enforces canonical Base64, decoded bytes, and MIME signatures", () => {
    const exactBytes = Buffer.alloc(URL_PREVIEW_MAX_IMAGE_BYTES);
    Buffer.from([0xff, 0xd8, 0xff]).copy(exactBytes);
    const oversizedBytes = Buffer.alloc(URL_PREVIEW_MAX_IMAGE_BYTES + 1);
    Buffer.from([0xff, 0xd8, 0xff]).copy(oversizedBytes);
    const exactEncoded = exactBytes.toString("base64");
    const oversizedEncoded = oversizedBytes.toString("base64");
    assert.equal(
        exactEncoded.length,
        oversizedEncoded.length,
        "encoded-length checks alone cannot distinguish the one-byte overflow"
    );

    const exactDataUrl = `data:image/jpeg;base64,${exactEncoded}`;
    assert.equal(exactDataUrl.length, URL_PREVIEW_MAX_IMAGE_DATA_URL_LENGTH);
    assert.equal(UrlPreviewResultSchema.safeParse({ ...result, imageDataUrl: exactDataUrl }).success, true);
    assert.equal(
        UrlPreviewResultSchema.safeParse({
            ...result,
            imageDataUrl: `data:image/jpeg;base64,${oversizedEncoded}`
        }).success,
        false
    );

    const canonicalShortJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString("base64");
    assert.equal(canonicalShortJpeg.endsWith("AA=="), true);
    const nonCanonicalSameBytes = canonicalShortJpeg.replace(/AA==$/, "AB==");
    for (const malformed of [
        `data:image/jpeg;base64,${canonicalShortJpeg.slice(0, -1)}`,
        `data:image/jpeg;base64,${nonCanonicalSameBytes}`,
        `data:image/jpeg;base64,${canonicalShortJpeg}\n`
    ]) {
        assert.equal(UrlPreviewResultSchema.safeParse({ ...result, imageDataUrl: malformed }).success, false);
    }

    assert.equal(
        UrlPreviewResultSchema.safeParse({
            ...result,
            imageDataUrl: VALID_PNG_DATA_URL.replace("data:image/png", "data:image/jpeg")
        }).success,
        false,
        "the declared MIME type must match the decoded signature"
    );
});

test("typed preview failures publish only the reviewed fixed contract", async () => {
    const [operation] = buildUrlPreviewOperations({
        proxy: {
            async preview() {
                throw new UrlPreviewProxyError("url_preview_blocked");
            }
        }
    });
    assert.ok(operation);
    const response = await executeOperation(
        operation,
        { input: { url: "https://private.example/secret?token=PRIVATE" }, credential: "password" },
        { logger },
        { password: "password" }
    );
    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "url_preview_blocked");
    assert.equal(response.error?.retryable, false);
    assert.equal(response.error?.message, "URL preview target is not allowed");
    assert.doesNotMatch(JSON.stringify(response), /private\.example|token=PRIVATE/);
});

test("Fastify mounts the preview only behind bearer authentication", async () => {
    const operations = buildUrlPreviewOperations({ proxy: { preview: async () => result } });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: { password: "password" }
    });
    await app.ready();
    try {
        const unauthorized = await app.inject({
            method: "POST",
            url: "/api/v1/url-preview",
            payload: { url: "https://example.com" }
        });
        assert.equal(unauthorized.statusCode, 401);

        const authorized = await app.inject({
            method: "POST",
            url: "/api/v1/url-preview",
            headers: { authorization: "Bearer password" },
            payload: { url: "https://example.com" }
        });
        assert.equal(authorized.statusCode, 200);
        assert.deepEqual(authorized.json().data, result);
    } finally {
        await app.close();
    }
});

test("backend admission stop aborts a live preview before beginning listener drain", async () => {
    let requestSignal: AbortSignal | undefined;
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>(resolve => {
        markRequestStarted = resolve;
    });
    const proxy = urlPreviewProxyTestAdapter.create({
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async (_target, init) => {
            requestSignal = init.signal;
            markRequestStarted();
            await new Promise<void>((_resolve, reject) => {
                const fail = () => reject(Object.assign(new Error("preview stop"), { name: "AbortError" }));
                if (init.signal.aborted) fail();
                else init.signal.addEventListener("abort", fail, { once: true });
            });
            throw new Error("unreachable");
        }
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildUrlPreviewOperations({ proxy })), {
        logger,
        auth: { password: "password" }
    });
    await proxy.service.start();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const responsePending = fetch(`http://127.0.0.1:${address.port}/api/v1/url-preview`, {
        method: "POST",
        headers: { authorization: "Bearer password", "content-type": "application/json" },
        body: JSON.stringify({ url: "https://page.example.test" })
    });
    await requestStarted;

    let listenerObservedPreviewAbort = false;
    const listener: Service = {
        name: "live-preview-test-listener",
        start() {},
        stop() {
            listenerObservedPreviewAbort = requestSignal?.aborted === true;
            return app.close();
        }
    };
    const noOpListener: Service = { name: "no-op-listener", start() {}, stop() {} };
    try {
        await stopBackendExternalAdmission({
            urlPreview: proxy.service,
            rcsMediaDispatch: { close() {} },
            listeners: [listener, noOpListener]
        });
        const response = await responsePending;
        assert.equal(listenerObservedPreviewAbort, true);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
    } finally {
        await Promise.allSettled([proxy.service.stop?.(), app.close(), responsePending]);
    }
});

test("OpenAPI publishes the bounded request, embedded-image response, and fixed failures", () => {
    const operations = buildUrlPreviewOperations({ proxy: { preview: async () => result } });
    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "URL Preview Contract",
        version: "1.0.0"
    }) as Record<string, any>;
    const operation = document.paths["/api/v1/url-preview"].post;
    assert.deepEqual(operation.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    const input = operation.requestBody.content["application/json"].schema;
    assert.equal(input.additionalProperties, false);
    assert.equal(input.properties.url.maxLength, 2_048);
    const output = operation.responses["200"].content["application/json"].schema.properties.data;
    assert.equal(output.additionalProperties, false);
    assert.equal(output.properties.imageDataUrl.maxLength, 699_075);
    assert.deepEqual(
        ["400", "413", "503"]
            .map(status => {
                const examples = operation.responses[status].content["application/json"].examples;
                return Object.values(examples)[0] as { value: { error: { type: string } } };
            })
            .map(example => example.value.error.type),
        ["url_preview_blocked", "url_preview_too_large", "url_preview_unavailable"]
    );
});

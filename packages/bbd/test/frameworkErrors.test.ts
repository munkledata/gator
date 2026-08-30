import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyReply, type FastifyServerOptions } from "fastify";
import {
    createSafeFastifyFrameworkErrors,
    installSafeFastifyErrorHandler
} from "../src/api/frameworkErrors";
import type { Logger } from "../src/core/logger";

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function assertSafeBoundaryHeaders(headers: Record<string, unknown>): void {
    assert.equal(typeof headers["content-security-policy"], "string");
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["x-frame-options"], "DENY");
    assert.equal(headers["referrer-policy"], "no-referrer");
    assert.equal(headers["cache-control"], "no-store");
}

function recordingLogger(options: { throwOnError?: boolean } = {}): { logger: Logger; calls: string[] } {
    const calls: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        calls.push(message);
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: message => {
            record(message);
            if (options.throwOnError) throw new Error("LOGGER_PRIVATE_CANARY_88fa");
        },
        fatal: record,
        child: () => logger
    };
    return { logger, calls };
}

function directReply(): {
    reply: FastifyReply;
    headers: Record<string, string>;
    statusCode: () => number | undefined;
    body: () => unknown;
} {
    const headers: Record<string, string> = {};
    let statusCode: number | undefined;
    let body: unknown;
    const reply = {
        header(name: string, value: string) {
            headers[name.toLowerCase()] = value;
            return reply;
        },
        code(value: number) {
            statusCode = value;
            return reply;
        },
        type(value: string) {
            headers["content-type"] = value;
            return reply;
        },
        send(value: unknown) {
            body = value;
            return reply;
        }
    } as unknown as FastifyReply;
    return { reply, headers, statusCode: () => statusCode, body: () => body };
}

test("a malformed URL returns the reviewed fixed 400 without reflecting its value", async () => {
    const { logger, calls } = recordingLogger();
    const app = Fastify({ frameworkErrors: createSafeFastifyFrameworkErrors(logger) });
    app.get("/test/:value", async () => "unused");
    const rejectedValue = "FRAMEWORK_BAD_URL_PRIVATE_CANARY_49d1";
    try {
        const res = await app.inject({ method: "GET", url: `/test/%${rejectedValue}` });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body, "Bad request");
        assert.equal(res.body.includes(rejectedValue), false);
        assert.match(String(res.headers["content-type"]), /^text\/plain/);
        assert.deepEqual(calls, []);
        assertSafeBoundaryHeaders(res.headers);
    } finally {
        await app.close();
    }
});

test("an overlong route parameter returns a fixed safe 414 without reflecting its value", async () => {
    const { logger, calls } = recordingLogger();
    // Do not install a wildcard fallback here: find-my-way intentionally tries one before its
    // max-parameter handler, while the API-only TLS/tunnel listeners have no such fallback.
    const app = Fastify({ frameworkErrors: createSafeFastifyFrameworkErrors(logger) });
    app.get("/:value", async () => "unused");
    const rejectedValue = "sensitive-".repeat(30);
    try {
        const res = await app.inject({ method: "GET", url: `/${rejectedValue}` });
        assert.equal(res.statusCode, 414);
        assert.equal(res.body, "Bad request");
        assert.equal(res.body.includes(rejectedValue), false);
        assert.match(String(res.headers["content-type"]), /^text\/plain/);
        assert.deepEqual(calls, []);
        assertSafeBoundaryHeaders(res.headers);
    } finally {
        await app.close();
    }
});

test("an unexpected framework failure returns and logs one correlated generic envelope", () => {
    const privateProse = "FRAMEWORK_ERROR_PROSE_CANARY_30e5";
    const privatePath = "/Users/alice/FRAMEWORK_PATH_CANARY_91d3/messages.db";
    const privateSql = "SELECT text FROM message WHERE token = 'FRAMEWORK_SQL_CANARY_c769'";
    const privateStack = `Error: ${privateProse}\n    at ${privatePath}:12:3`;
    const privateCanaries = [
        privateProse,
        privatePath,
        privateSql,
        privateStack,
        "FRAMEWORK_SQL_CANARY_c769"
    ];
    const frameworkError = Object.assign(new Error(privateProse), {
        code: "EIO",
        errno: -5,
        path: privatePath,
        sql: privateSql
    });
    frameworkError.stack = privateStack;
    const { logger, calls } = recordingLogger();
    const handler = createSafeFastifyFrameworkErrors(logger);
    const response = directReply();

    handler(
        frameworkError as unknown as Parameters<typeof handler>[0],
        {} as Parameters<typeof handler>[1],
        response.reply as Parameters<typeof handler>[2]
    );

    assert.equal(response.statusCode(), 500);
    const body = response.body() as { error?: { requestId?: string } };
    const requestId = body.error?.requestId;
    assert.match(requestId ?? "", REQUEST_ID_RE);
    assert.deepEqual(body, {
        status: 500,
        message: "Server Error",
        error: {
            type: "internal_error",
            message: "an internal server error occurred",
            retryable: false,
            requestId
        }
    });
    assert.deepEqual(calls, [`http request failed; requestId=${requestId}; code=EIO errno=-5`]);
    assertSafeBoundaryHeaders(response.headers);
    const observable = `${JSON.stringify(body)}\n${calls.join("\n")}`;
    for (const canary of privateCanaries) assert.equal(observable.includes(canary), false, canary);
});

test("an unexpected framework response survives a throwing logger", () => {
    const { logger, calls } = recordingLogger({ throwOnError: true });
    const handler = createSafeFastifyFrameworkErrors(logger);
    const response = directReply();
    const frameworkError = Object.assign(new Error("FRAMEWORK_LOGGER_FAILURE_PRIVATE_CANARY_291e"), {
        code: "EIO"
    });

    assert.doesNotThrow(() =>
        handler(
            frameworkError as unknown as Parameters<typeof handler>[0],
            {} as Parameters<typeof handler>[1],
            response.reply as Parameters<typeof handler>[2]
        )
    );

    assert.equal(response.statusCode(), 500);
    const body = response.body() as { error?: { requestId?: string } };
    assert.match(body.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(body).includes("FRAMEWORK_LOGGER_FAILURE_PRIVATE_CANARY_291e"), false);
    assert.equal(JSON.stringify(body).includes("LOGGER_PRIVATE_CANARY_88fa"), false);
    assert.equal(calls.length, 1);
    assert.match(calls[0] ?? "", new RegExp(`requestId=${body.error?.requestId}`));
    assertSafeBoundaryHeaders(response.headers);
});

test("the framework fallback bypasses the global handler without a double-send", async () => {
    const privateCanary = "ASYNC_CONSTRAINT_PRIVATE_CANARY_31ac";
    const { logger, calls } = recordingLogger();
    // find-my-way intentionally detects callback-style constraints by function arity at runtime,
    // but its public type currently exposes only the synchronous form.
    const asyncConstraint = {
        name: "secret",
        storage() {
            const routes = new Map<string, unknown>();
            return {
                get: (value: string) => routes.get(value) ?? null,
                set(value: string, route: unknown): void {
                    routes.set(value, route);
                }
            };
        },
        deriveConstraint(_request: unknown, _context: unknown, done: (error: Error) => void): void {
            done(new Error(privateCanary));
        },
        validate() {
            return true;
        }
    } as unknown as NonNullable<NonNullable<FastifyServerOptions["routerOptions"]>["constraints"]>[string];
    const app = Fastify({
        frameworkErrors: createSafeFastifyFrameworkErrors(logger),
        routerOptions: {
            constraints: {
                secret: asyncConstraint
            }
        }
    });
    installSafeFastifyErrorHandler(app, logger);
    app.route({
        method: "GET",
        url: "/constraint",
        constraints: { secret: "alpha" },
        handler: async () => ({ unused: true })
    });

    try {
        const response = await app.inject({ method: "GET", url: "/constraint?token=private" });
        assert.equal(response.statusCode, 500);
        assert.match(String(response.headers["content-type"]), /^application\/json/);
        const body = response.json();
        const requestId = body.error?.requestId as string | undefined;
        assert.match(requestId ?? "", REQUEST_ID_RE);
        assert.deepEqual(body, {
            status: 500,
            message: "Server Error",
            error: {
                type: "internal_error",
                message: "an internal server error occurred",
                retryable: false,
                requestId
            }
        });
        assert.deepEqual(calls, [`http request failed; requestId=${requestId}; details=omitted`]);
        assert.equal(`${response.body}\n${calls.join("\n")}`.includes(privateCanary), false);
        assertSafeBoundaryHeaders(response.headers);
    } finally {
        await app.close();
    }
});

test("the global Fastify handler returns a correlated generic 500 and never reads private prose", async () => {
    const privateCanary = "FASTIFY_GLOBAL_ERROR_PRIVATE_CANARY_b8c5";
    let messageReads = 0;
    const handlerError = Object.assign(new Error("placeholder"), { code: "EIO", errno: -5 });
    Object.defineProperty(handlerError, "message", {
        configurable: true,
        get: () => {
            messageReads += 1;
            throw new Error(privateCanary);
        }
    });
    const calls: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        calls.push(message);
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    const app = Fastify({ frameworkErrors: createSafeFastifyFrameworkErrors(logger) });
    installSafeFastifyErrorHandler(app, logger);
    app.get("/future-route", async () => {
        throw handlerError;
    });

    try {
        const response = await app.inject({ method: "GET", url: "/future-route?token=private" });
        assert.equal(response.statusCode, 500);
        const body = response.json();
        const requestId = body.error?.requestId as string | undefined;
        assert.match(requestId ?? "", REQUEST_ID_RE);
        assert.deepEqual(body, {
            status: 500,
            message: "Server Error",
            error: {
                type: "internal_error",
                message: "an internal server error occurred",
                retryable: false,
                requestId
            }
        });
        assert.deepEqual(calls, [`http request failed; requestId=${requestId}; code=EIO errno=-5`]);
        assert.equal(messageReads, 0);
        assert.equal(`${response.body}\n${calls.join("\n")}`.includes(privateCanary), false);
        assertSafeBoundaryHeaders(response.headers);
    } finally {
        await app.close();
    }
});

test("an oversized legacy JSON attachment returns the fixed multipart migration error", async () => {
    const { logger, calls } = recordingLogger();
    const app = Fastify({
        bodyLimit: 64,
        frameworkErrors: createSafeFastifyFrameworkErrors(logger)
    });
    installSafeFastifyErrorHandler(app, logger);
    app.post("/api/v1/message/attachment", async () => ({ unused: true }));
    app.post("/api/v1/other", async () => ({ unused: true }));
    const payload = { attachment: "x".repeat(128) };

    try {
        const legacyResponse = await app.inject({
            method: "POST",
            url: "/api/v1/message/attachment",
            payload
        });
        assert.equal(legacyResponse.statusCode, 413);
        assert.deepEqual(legacyResponse.json(), {
            status: 413,
            message: "Payload Too Large",
            error: {
                type: "payload_too_large",
                message:
                    "This legacy JSON attachment request is too large. Upgrade the client and use " +
                    "multipart/form-data at POST /api/v1/message/attachment/upload for supported " +
                    "attachment transports.",
                retryable: false
            }
        });
        assertSafeBoundaryHeaders(legacyResponse.headers);

        const otherResponse = await app.inject({ method: "POST", url: "/api/v1/other", payload });
        assert.equal(otherResponse.statusCode, 413);
        assert.equal(otherResponse.json().error.message, "request body is too large");
        assert.deepEqual(calls, []);
    } finally {
        await app.close();
    }
});

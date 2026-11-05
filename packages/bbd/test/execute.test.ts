import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { executeOperation, BridgeUnavailableError, NotFoundError } from "../src/api/execute";
import { defineOperation } from "../src/api/Operation";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { IdempotencyCacheError } from "../src/messaging/IdempotencyCache";

const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const echo = defineOperation({
    name: "echo",
    method: "POST",
    path: "/echo",
    auth: true,
    input: z.object({ msg: z.string() }),
    outputSchema: z.object({ echoed: z.string() }).strict(),
    handler: (_c, i) => ({ echoed: i.msg })
});

const openPing = defineOperation({
    name: "ping",
    method: "GET",
    path: "/ping",
    auth: false,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    handler: () => ({ ok: true })
});

test("no-auth operation runs and wraps the result in a success envelope", async () => {
    const r = await executeOperation(openPing, { input: {} }, ctx, { password: "x" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true });
});

test("auth operation: missing or wrong credential -> 401", async () => {
    assert.equal((await executeOperation(echo, { input: { msg: "hi" } }, ctx, { password: "pw" })).status, 401);
    assert.equal(
        (await executeOperation(echo, { input: { msg: "hi" }, credential: "wrong" }, ctx, { password: "pw" })).status,
        401
    );
});

test("auth operation: correct credential + valid input -> 200", async () => {
    const r = await executeOperation(echo, { input: { msg: "hi" }, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { echoed: "hi" });
});

test("invalid input -> 400 with a validation error", async () => {
    const r = await executeOperation(echo, { input: { msg: 123 }, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(r.status, 400);
    assert.equal(r.error?.type, "validation");
});

test("a declared validation fallback owns invalid-input prose without reflecting values", async () => {
    const privateCanary = "PRIVATE_INPUT_VALIDATION_CANARY_7cf1";
    let handlerCalls = 0;
    const op = defineOperation({
        name: "fixed-input-validation",
        method: "POST",
        path: "/fixed-input-validation",
        auth: false,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        errors: [
            {
                status: 400,
                description: "The request did not match the reviewed input contract.",
                type: "validation",
                retryable: false,
                exampleMessage: "request validation failed",
                fallbackMessage: "request validation failed"
            }
        ],
        handler: () => {
            handlerCalls += 1;
            return { ok: true };
        }
    });

    const result = await executeOperation(
        op,
        { input: { value: { privateCanary } } },
        ctx,
        { password: "x" }
    );
    assert.equal(result.status, 400);
    assert.deepEqual(result.error, {
        type: "validation",
        message: "request validation failed",
        retryable: false
    });
    assert.equal(handlerCalls, 0);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
});

test("a throwing handler -> 500", async () => {
    const boom = defineOperation({
        name: "boom",
        method: "GET",
        path: "/boom",
        auth: false,
        input: z.object({}).passthrough(),
        outputSchema: z.never(),
        handler: () => {
            throw new Error("kaboom");
        }
    });
    assert.equal((await executeOperation(boom, { input: {} }, ctx, { password: "x" })).status, 500);
});

test("a throwing handler logs one reviewed string without private operation or error prose", async () => {
    const privateProse = "EXECUTE_ERROR_PROSE_CANARY_674d";
    const privatePath = "/Users/alice/EXECUTE_PATH_CANARY_0901/messages.db";
    const privateSql = "SELECT text FROM message WHERE token = 'EXECUTE_SQL_CANARY_d952'";
    const privateUrl = "https://user:pass@example.test/private?token=EXECUTE_URL_TOKEN_CANARY_80e9";
    const privateStack = `Error: ${privateProse}\n    at ${privatePath}:12:3`;
    const privateCanaries = [
        privateProse,
        privatePath,
        privateSql,
        privateUrl,
        privateStack,
        "EXECUTE_SQL_CANARY_d952",
        "EXECUTE_URL_TOKEN_CANARY_80e9"
    ];
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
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
    const handlerError = Object.assign(new Error(`${privateProse} ${privateUrl}`), {
        code: "EIO",
        errno: -5,
        path: privatePath,
        sql: privateSql
    });
    handlerError.stack = privateStack;
    const boom = defineOperation({
        name: `not a reviewed operation ${privateProse}`,
        method: "GET",
        path: "/private-error-canary",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        handler: () => {
            throw handlerError;
        }
    });

    const result = await executeOperation(boom, { input: {} }, { logger }, { password: "x" });
    assert.equal(result.status, 500);
    const requestId = result.error?.requestId;
    assert.match(requestId ?? "", REQUEST_ID_RE);
    assert.deepEqual(result.error, {
        type: "internal_error",
        message: "an internal server error occurred",
        retryable: false,
        requestId
    });
    assert.deepEqual(calls, [{
        message: `operation "unknown" failed; requestId=${requestId}; code=EIO errno=-5`,
        args: []
    }]);
    const publicAndRetainedText = JSON.stringify({ result, calls });
    for (const canary of privateCanaries) {
        assert.equal(publicAndRetainedText.includes(canary), false, `response or log leaked ${canary}`);
    }
});

test("an unclassified non-Error throw is never string-coerced into the response", async () => {
    const privateCanary = "EXECUTE_TOSTRING_CANARY_648b token=private";
    let stringCoercions = 0;
    const boom = defineOperation({
        name: "non-error-throw",
        method: "GET",
        path: "/non-error-throw",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        handler: () => {
            throw {
                code: "EIO",
                toString: () => {
                    stringCoercions += 1;
                    return privateCanary;
                }
            };
        }
    });

    const result = await executeOperation(boom, { input: {} }, ctx, { password: "x" });
    assert.equal(stringCoercions, 0);
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
    assert.deepEqual(
        { type: result.error?.type, message: result.error?.message, retryable: result.error?.retryable },
        { type: "internal_error", message: "an internal server error occurred", retryable: false }
    );
});

test("handler errors cannot publish undeclared type or retry metadata", async () => {
    const privateCanary = "PRIVATE_UNDECLARED_STATUS_ERROR_CANARY_4c19";
    const op = defineOperation({
        name: "undeclared-error-metadata",
        method: "GET",
        path: "/undeclared-error-metadata",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        handler: () => {
            throw Object.assign(new Error(privateCanary), {
                status: 503,
                type: "invented_at_runtime",
                retryable: true
            });
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.equal(result.status, 500);
    assert.equal(result.error?.type, "internal_error");
    assert.equal(result.error?.message, "an internal server error occurred");
    assert.equal(result.error?.retryable, false);
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
});

test("handler errors preserve metadata from the operation's reviewed contract", async () => {
    const privateCanary = "DECLARED_ERROR_PRIVATE_MESSAGE_CANARY_9e28";
    const op = defineOperation({
        name: "declared-error-metadata",
        method: "GET",
        path: "/declared-error-metadata",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        errors: [
            {
                status: 503,
                description: "A reviewed transient capacity failure.",
                type: "reviewed_capacity",
                retryable: true,
                exampleMessage: "capacity is temporarily unavailable"
            }
        ],
        handler: () => {
            throw Object.assign(new Error(privateCanary), {
                status: 503,
                type: "reviewed_capacity",
                // The declaration is the source of truth, not a mutable thrown property.
                retryable: false
            });
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.equal(result.status, 503);
    assert.deepEqual(result.error, {
        message: "Service Unavailable",
        type: "reviewed_capacity",
        retryable: true
    });
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
});

test("a declared error publishes prose only when it exactly matches its reviewed example", async () => {
    const reviewedMessage = "capacity is temporarily unavailable";
    const op = defineOperation({
        name: "reviewed-error-message",
        method: "GET",
        path: "/reviewed-error-message",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        errors: [
            {
                status: 503,
                description: "A reviewed transient capacity failure.",
                type: "reviewed_capacity",
                retryable: true,
                exampleMessage: reviewedMessage
            }
        ],
        handler: () => {
            throw Object.assign(new Error(reviewedMessage), { status: 503, type: "reviewed_capacity" });
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.deepEqual(result.error, {
        message: reviewedMessage,
        type: "reviewed_capacity",
        retryable: true
    });
});

test("throwing status/type/message getters fail closed without rejecting the invocation", async () => {
    const privateCanary = "HOSTILE_ERROR_GETTER_SECRET_CANARY_023a";
    let messageReads = 0;
    const hostile = new Error("placeholder");
    Object.defineProperties(hostile, {
        status: {
            configurable: true,
            get: () => 503
        },
        type: {
            configurable: true,
            get: () => {
                throw new Error(privateCanary);
            }
        },
        message: {
            configurable: true,
            get: () => {
                messageReads += 1;
                throw new Error(privateCanary);
            }
        }
    });
    const op = defineOperation({
        name: "hostile-error-getters",
        method: "GET",
        path: "/hostile-error-getters",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        errors: [
            {
                status: 503,
                description: "A reviewed transient capacity failure.",
                type: "reviewed_capacity",
                retryable: true,
                exampleMessage: "capacity is temporarily unavailable"
            }
        ],
        handler: () => {
            throw hostile;
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.equal(result.status, 500);
    assert.equal(result.error?.type, "internal_error");
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
    assert.equal(messageReads, 0, "the hostile message getter is never needed for an unclassified error");
});

test("hostile Proxy prototype traps cannot escape the generic boundary", async () => {
    const privateCanary = "HOSTILE_ERROR_PROXY_SECRET_CANARY_2d19";
    const hostile = new Proxy(new Error(privateCanary), {
        getPrototypeOf: () => {
            throw new Error(privateCanary);
        }
    });
    const op = defineOperation({
        name: "hostile-error-proxy",
        method: "GET",
        path: "/hostile-error-proxy",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        handler: () => {
            throw hostile;
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.equal(result.status, 500);
    assert.equal(result.error?.type, "internal_error");
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
});

test("a mutated idempotency error cannot select inherited response-table keys", async () => {
    const privateCanary = "IDEMPOTENCY_INHERITED_KEY_PRIVATE_CANARY_01fa";
    const hostile = new IdempotencyCacheError("idempotency_key_invalid", privateCanary);
    Object.defineProperty(hostile, "type", { configurable: true, value: "constructor" });
    const op = defineOperation({
        name: "hostile-idempotency-type",
        method: "GET",
        path: "/hostile-idempotency-type",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        handler: () => {
            throw hostile;
        }
    });

    const result = await executeOperation(op, { input: {} }, ctx, { password: "x" });
    assert.equal(result.status, 500);
    assert.equal(result.error?.type, "internal_error");
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    assert.equal(JSON.stringify(result).includes(privateCanary), false);
});

test("rate limiter locks after repeated failures -> 403 even with a good credential", async () => {
    const rl = new RateLimiter(2, 1000, () => 0);
    const auth = { password: "pw", rateLimiter: rl };
    await executeOperation(echo, { input: { msg: "x" }, credential: "bad", rateLimitKey: "ip" }, ctx, auth);
    await executeOperation(echo, { input: { msg: "x" }, credential: "bad", rateLimitKey: "ip" }, ctx, auth);
    const locked = await executeOperation(
        echo,
        { input: { msg: "x" }, credential: "pw", rateLimitKey: "ip" },
        ctx,
        auth
    );
    assert.equal(locked.status, 403);
});

test("adminOnly op rejects the shared-password path but accepts the trusted local channel (audit F15)", async () => {
    const adminOp = defineOperation({
        name: "destroy",
        method: "POST",
        path: "/destroy",
        auth: true,
        adminOnly: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ destroyed: z.boolean() }).strict(),
        handler: () => ({ destroyed: true })
    });
    // Correct password but NOT the trusted local channel -> 403 (admin_only), never runs.
    const denied = await executeOperation(adminOp, { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(denied.status, 403);
    assert.equal(denied.error?.type, "admin_only");
    // Trusted local channel -> allowed.
    const ok = await executeOperation(adminOp, { input: {}, trusted: true }, ctx, { password: "pw" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data, { destroyed: true });
});

test("a handler throwing NotFoundError maps to a fixed 404 without reflecting its detail", async () => {
    const privateCanary = "NOT_FOUND_PRIVATE_GUID_CANARY_8d37";
    const op = defineOperation({
        name: "get-missing",
        method: "GET",
        path: "/get-missing",
        auth: false,
        input: z.object({}).passthrough(),
        outputSchema: z.never(),
        handler: () => {
            throw new NotFoundError(`chat "${privateCanary}" does not exist`);
        }
    });
    const r = await executeOperation(op, { input: {} }, ctx, { password: "pw" });
    assert.equal(r.status, 404);
    assert.equal(r.error?.message, "requested resource was not found");
    assert.equal(JSON.stringify(r).includes(privateCanary), false);
});

test("auth operation: empty configured password never authenticates -> 401 for any credential (incl. empty)", async () => {
    // An empty configured password is a disabled/unset password; it must never authenticate,
    // regardless of what the caller presents (including a matching empty string).
    assert.equal(
        (await executeOperation(echo, { input: { msg: "hi" }, credential: "" }, ctx, { password: "" })).status,
        401
    );
    assert.equal(
        (await executeOperation(echo, { input: { msg: "hi" }, credential: "anything" }, ctx, { password: "" })).status,
        401
    );
});

test("a handler throwing BridgeUnavailableError maps to a fixed 503 without reflecting its detail", async () => {
    const privateCanary = "BRIDGE_UNAVAILABLE_PRIVATE_CANARY_d0e2";
    const op = defineOperation({
        name: "bridge-down-op",
        method: "POST",
        path: "/x",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        summary: "t",
        handler: async () => {
            throw new BridgeUnavailableError(privateCanary);
        }
    });
    const r = await executeOperation(op, { input: {} }, ctx, { password: "pw" });
    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "bridge_unavailable");
    assert.equal(r.error?.retryable, true);
    assert.equal(r.error?.message, "the RCS bridge is restarting — retry shortly");
    assert.equal(JSON.stringify(r).includes(privateCanary), false);
});

test("invalid input publishes a fixed sentence with issue codes, never Zod's prose", async () => {
    const r = await executeOperation(echo, { input: { msg: 123 }, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(r.status, 400);
    assert.deepEqual(r.error, { type: "validation", message: "request validation failed; codes=invalid_type" });
    assert.equal(JSON.stringify(r).includes("msg"), false, "request keys are not reflected");
});

test("a trusted admin-only success writes one audit line naming the operation and its input keys", async () => {
    const calls: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        calls.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const op = defineOperation({
        name: "admin-audit-probe",
        method: "POST",
        path: "/api/v1/admin/audit-probe",
        auth: true,
        adminOnly: true,
        input: z.object({ zeta: z.string(), alpha: z.number() }),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => ({ ok: true })
    });
    const trusted = await executeOperation(
        op,
        { input: { zeta: "SECRET_VALUE_CANARY_41", alpha: 1 }, trusted: true },
        { logger },
        { password: "pw" }
    );
    assert.equal(trusted.status, 200);
    assert.deepEqual(
        calls.filter(line => line.startsWith("admin operation succeeded;")),
        ["admin operation succeeded; operation=admin-audit-probe; inputKeys=alpha,zeta"]
    );
    assert.equal(calls.join("\n").includes("SECRET_VALUE_CANARY_41"), false, "values never reach the audit line");

    const untrusted = await executeOperation(
        op,
        { input: { zeta: "x", alpha: 1 }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(untrusted.status, 403);
    assert.equal(calls.filter(line => line.startsWith("admin operation succeeded;")).length, 1);
});

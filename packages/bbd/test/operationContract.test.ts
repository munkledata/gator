import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
    defineContractOperation,
    defineOperation,
    type ContractOperation,
    type Operation
} from "../src/api/Operation";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";

const AUTH = { password: "test-password" };

test("a contract operation sends the schema-validated output while legacy operations remain unchanged", async () => {
    const op = defineContractOperation({
        name: "contract-success",
        method: "POST",
        path: "/api/v1/contract-success",
        auth: false,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ echoed: z.string() }),
        examples: [{ name: "basic", input: { value: "hello" }, output: { echoed: "hello" } }],
        handler: (_ctx, input) => ({ echoed: input.value, legacyExtra: "preserved" })
    });

    const response = await executeOperation(op, { input: { value: "hello" } }, {
        logger: createConsoleLogger("contract-test", { level: "fatal" })
    }, AUTH);

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { echoed: "hello" }, "the generated contract and emitted data stay identical");
});

test("an output contract violation returns a safe typed 500 and never logs response data", async () => {
    const logs: string[] = [];
    const secret = "do-not-log-this-response-value";
    const op = defineContractOperation({
        name: "contract-failure",
        method: "GET",
        path: "/api/v1/contract-failure",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ count: z.number() }),
        handler: () => ({ privateRecordKey: secret }) as unknown as { count: number }
    });

    const response = await executeOperation(op, { input: {} }, {
        logger: createConsoleLogger("contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        })
    }, AUTH);

    assert.equal(response.status, 500);
    assert.equal(response.message, "Server Error");
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.retryable, false);
    assert.equal(response.error?.message, "operation returned an invalid response");
    const requestId = response.error?.requestId;
    assert.match(requestId ?? "", /^[0-9a-f-]{36}$/i);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /contract-failure.*output schema/);
    assert.match(logs[0]!, new RegExp(`requestId=${requestId}`));
    assert.doesNotMatch(logs[0]!, /do-not-log|privateRecordKey|response-value/);
    assert.doesNotMatch(JSON.stringify(response), /do-not-log|privateRecordKey|response-value/);
});

test("a throwing output-schema callback is contained without reflecting its error", async () => {
    const logs: string[] = [];
    const op = defineContractOperation({
        name: "throwing-output-schema",
        method: "GET",
        path: "/api/v1/throwing-output-schema",
        auth: false,
        input: z.object({}),
        outputSchema: z.unknown().superRefine(() => {
            throw new Error("schema callback included a private value");
        }),
        handler: () => ({ value: "also private" })
    });

    const response = await executeOperation(op, { input: {} }, {
        logger: createConsoleLogger("contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        })
    }, AUTH);

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    const requestId = response.error?.requestId;
    assert.match(requestId ?? "", /^[0-9a-f-]{36}$/i);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /throwing-output-schema.*validation threw/);
    assert.match(logs[0]!, new RegExp(`requestId=${requestId}`));
    assert.doesNotMatch(logs[0]!, /private|also private/);
    assert.doesNotMatch(JSON.stringify(response), /private|also private/);
});

test("a throwing input-schema callback is contained without reflecting its error", async () => {
    const logs: string[] = [];
    const op = defineContractOperation({
        name: "throwing-input-schema",
        method: "POST",
        path: "/api/v1/throwing-input-schema",
        auth: false,
        input: z.unknown().superRefine(() => {
            throw new Error("input validator included a private value");
        }),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true })
    });

    const response = await executeOperation(op, { input: { privateInput: "also private" } }, {
        logger: createConsoleLogger("contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        })
    }, AUTH);

    assert.equal(response.status, 500);
    assert.equal(response.message, "Server Error");
    assert.equal(response.error?.type, "internal_error");
    assert.match(response.error?.requestId ?? "", /^[0-9a-f-]{36}$/i);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /throwing-input-schema.*requestId=/);
    assert.doesNotMatch(logs[0]!, /private|also private/);
});

test("defineOperation applies an explicit output contract to its execution result", async () => {
    const op = defineOperation({
        name: "typed-operation",
        method: "GET",
        path: "/api/v1/typed-operation",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ checked: z.boolean() }).strict(),
        handler: () => ({ checked: true })
    });

    const response = await executeOperation(op, { input: {} }, {
        logger: createConsoleLogger("contract-test", { level: "fatal" })
    }, AUTH);
    assert.deepEqual(response.data, { checked: true });
});

test("defineContractOperation binds handler types to its schemas", () => {
    const invalid = defineContractOperation({
        name: "compile-time-output-mismatch",
        method: "GET",
        path: "/api/v1/compile-time-output-mismatch",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        // This fixture intentionally remains a compile error. If schema/handler inference ever
        // widens enough to accept it, TypeScript will fail on the now-unused expectation marker.
        // @ts-expect-error the handler must return the output schema's input type
        handler: () => ({ ok: "not-a-boolean" })
    });
    assert.equal(invalid.name, "compile-time-output-mismatch");
});

test("defineContractOperation fails closed for missing schemas and drifting examples", () => {
    const missingOutput = {
        name: "missing-output",
        method: "GET",
        path: "/api/v1/missing-output",
        auth: false,
        input: z.object({}),
        handler: () => ({ ok: true })
    } as unknown as ContractOperation;
    assert.throws(() => defineContractOperation(missingOutput), /requires outputSchema/);

    assert.throws(
        () =>
            defineOperation({
                name: "legacy-example-without-schema",
                method: "GET",
                path: "/api/v1/legacy-example-without-schema",
                auth: false,
                input: z.object({}),
                examples: [{ name: "unchecked", input: {}, output: { ok: true } }],
                handler: () => ({ ok: true })
            } as unknown as Operation),
        /requires outputSchema/
    );

    assert.throws(
        () =>
            defineContractOperation({
                name: "bad-input-example",
                method: "POST",
                path: "/api/v1/bad-input-example",
                auth: false,
                input: z.object({ count: z.number() }),
                outputSchema: z.object({ ok: z.boolean() }),
                examples: [
                    {
                        name: "invalid-request",
                        input: { count: "secret-example-value" } as unknown as { count: number },
                        output: { ok: true }
                    }
                ],
                handler: () => ({ ok: true })
            }),
        error => {
            assert.match(String(error), /input example "invalid-request"/);
            assert.doesNotMatch(String(error), /secret-example-value/);
            return true;
        }
    );

    assert.throws(
        () =>
            defineContractOperation({
                name: "bad-output-example",
                method: "POST",
                path: "/api/v1/bad-output-example",
                auth: false,
                input: z.object({ count: z.number() }),
                outputSchema: z.object({ ok: z.boolean() }),
                examples: [
                    {
                        name: "invalid-response",
                        input: { count: 1 },
                        output: { ok: "secret-example-value" } as unknown as { ok: boolean }
                    }
                ],
                handler: () => ({ ok: true })
            }),
        error => {
            assert.match(String(error), /output example "invalid-response"/);
            assert.doesNotMatch(String(error), /secret-example-value/);
            return true;
        }
    );

    assert.throws(
        () =>
            defineContractOperation({
                name: "bad-error-contract",
                method: "GET",
                path: "/api/v1/bad-error-contract",
                auth: false,
                input: z.object({}),
                outputSchema: z.object({ ok: z.boolean() }),
                errors: [{ status: 409, description: "Conflict", type: "Not A Stable Type" }],
                handler: () => ({ ok: true })
            }),
        /invalid error type/
    );

    assert.throws(
        () =>
            defineContractOperation({
                name: "duplicate-error-contract",
                method: "GET",
                path: "/api/v1/duplicate-error-contract",
                auth: false,
                input: z.object({}),
                outputSchema: z.object({ ok: z.boolean() }),
                errors: [
                    { status: 409, description: "First conflict", type: "already_exists" },
                    { status: 409, description: "Second conflict", type: "already_exists" }
                ],
                handler: () => ({ ok: true })
            }),
        /duplicate typed error metadata/
    );

    assert.throws(
        () =>
            defineContractOperation({
                name: "unsafe-public-error-message",
                method: "GET",
                path: "/api/v1/unsafe-public-error-message",
                auth: false,
                input: z.object({}),
                outputSchema: z.object({ ok: z.boolean() }),
                errors: [
                    {
                        status: 503,
                        description: "Temporarily unavailable.",
                        type: "temporary_failure",
                        additionalPublicMessages: [""]
                    }
                ],
                handler: () => ({ ok: true })
            }),
        /invalid public error messages/
    );
});

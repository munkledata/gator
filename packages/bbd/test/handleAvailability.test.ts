import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandleOperations } from "../src/api/operations/handleOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const INVALID_AVAILABILITY_RESPONSE_MESSAGE = "iMessage availability response was invalid";

function recordingLogger(): { logger: Logger; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const record = (message: string, ...args: unknown[]): void => {
        calls.push([message, ...args]);
    };
    const logger: Logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, calls };
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {};
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class FakeRunner implements AppleScriptRunner {
    async run(): Promise<string> {
        return "";
    }
}

function setup(connected = true) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const ops = buildHandleOperations({ sender });
    const op = ops.find(o => o.name === "check-imessage-availability")!;
    assert.ok(op.outputSchema, "availability responses are runtime validated");
    return { transport, sender, op };
}

test("availability accepts only boolean and NSNumber 1/0 acknowledgements", async () => {
    const cases: Array<{
        label: string;
        response: TransportResponse;
        expected: boolean;
        address: string;
        aliasType: "email" | "phone";
    }> = [
        { label: "boolean true", response: { extra: { available: true } }, expected: true, address: "user@example.com", aliasType: "email" },
        { label: "boolean false", response: { extra: { available: false } }, expected: false, address: "+15551234567", aliasType: "phone" },
        { label: "NSNumber 1", response: { data: { available: 1 } }, expected: true, address: "one@example.com", aliasType: "email" },
        { label: "NSNumber 0", response: { data: { available: 0 } }, expected: false, address: "+15557654321", aliasType: "phone" }
    ];

    for (const entry of cases) {
        const { transport, op } = setup();
        transport.response = entry.response;

        const response = await executeOperation(
            op,
            { input: { address: entry.address }, credential: "pw" },
            ctx,
            auth
        );

        assert.equal(response.status, 200, entry.label);
        assert.deepEqual(response.data, { available: entry.expected }, entry.label);
        assert.equal(transport.requests.length, 1, entry.label);
        assert.equal(transport.requests[0]!.action, "check-imessage-availability", entry.label);
        assert.deepEqual(
            transport.requests[0]!.data,
            { address: entry.address, aliasType: entry.aliasType },
            entry.label
        );
    }
});

test("availability rejects malformed or missing acknowledgements without reflecting helper values", async () => {
    const stringCanary = "PRIVATE_AVAILABILITY_VALUE_CANARY_4a2f";
    const objectCanary = "PRIVATE_AVAILABILITY_OBJECT_CANARY_6d91";
    const addressCanary = "PRIVATE_HANDLE_ADDRESS_CANARY_885c@example.invalid";
    const malformed: Array<{ label: string; response: TransportResponse }> = [
        { label: "missing", response: {} },
        { label: "null", response: { extra: { available: null }, data: { available: true } } },
        { label: "string", response: { extra: { available: stringCanary } } },
        { label: "object", response: { data: { available: { value: false, canary: objectCanary } } } },
        { label: "other number", response: { extra: { available: 2 } } }
    ];

    for (const entry of malformed) {
        const direct = setup();
        direct.transport.response = entry.response;
        await assert.rejects(
            direct.sender.checkIMessageAvailability(addressCanary),
            error => {
                assert.ok(error instanceof Error);
                assert.equal(error.name, "Error", entry.label);
                assert.equal(error.message, INVALID_AVAILABILITY_RESPONSE_MESSAGE, entry.label);
                assert.equal(error.message.includes(stringCanary), false, entry.label);
                assert.equal(error.message.includes(objectCanary), false, entry.label);
                assert.equal(error.message.includes(addressCanary), false, entry.label);
                return true;
            },
            entry.label
        );
        assert.equal(direct.transport.requests.length, 1, entry.label);

        const executed = setup();
        executed.transport.response = entry.response;
        const captured = recordingLogger();
        const response = await executeOperation(
            executed.op,
            { input: { address: addressCanary }, credential: "pw" },
            { logger: captured.logger },
            auth
        );
        assertGenericInternalError(response, [stringCanary, objectCanary, addressCanary]);
        assert.equal(executed.transport.requests.length, 1, entry.label);
        const logged = JSON.stringify(captured.calls);
        assert.equal(logged.includes(stringCanary), false, entry.label);
        assert.equal(logged.includes(objectCanary), false, entry.label);
        assert.equal(logged.includes(addressCanary), false, entry.label);
    }
});

test("availability errors cleanly when the helper isn't connected", async () => {
    const { transport, op } = setup(false);

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assertGenericInternalError(r, ["requires the Private API"]);
    assert.equal(transport.requests.length, 0);
});

test("availability: a helper-side error surfaces as a 500 envelope", async () => {
    const { transport, op } = setup();
    transport.response = { error: "IDS query failed" };

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assertGenericInternalError(r, ["IDS query failed"]);
});

test("availability validates input: missing address is a 400", async () => {
    const { op } = setup();
    const r = await executeOperation(op, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildHandleOperations,
    FixedWindowIMessageAvailabilityAdmissionGate,
    type IMessageAvailabilityAdmissionGate
} from "../src/api/operations/handleOperations";
import { executeOperation } from "../src/api/execute";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { HelperIMessageAvailabilityReader } from "../src/private-api/IMessageAvailabilityReader";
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
    failure?: unknown;
    responsePromise?: Promise<TransportResponse>;
    onSend?: () => void;
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        this.onSend?.();
        if (this.failure !== undefined) throw this.failure;
        if (this.responsePromise) return await this.responsePromise;
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

function setup(connected = true, admissionGate?: IMessageAvailabilityAdmissionGate) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const reader = new HelperIMessageAvailabilityReader(transport);
    const ops = buildHandleOperations({ imessageAvailability: reader, admissionGate });
    const op = ops.find(o => o.name === "check-imessage-availability")!;
    assert.ok(op.outputSchema, "availability responses are runtime validated");
    return { transport, reader, op };
}

test("availability grants paired devices only the read-only Messages scope", () => {
    const { op } = setup();
    assert.equal(op.method, "POST", "the private address must stay in the request body, not the URL");
    assert.equal(op.rejectHttpQuery, true, "the HTTP adapter must reject every query parameter");
    assert.deepEqual(op.deviceScopes, ["messages:read"]);
});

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
            direct.reader.check(addressCanary),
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

    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "imessage_availability_unavailable");
    assert.equal(r.error?.retryable, true);
    assert.equal(r.error?.message, "iMessage availability lookup is temporarily unavailable");
    assert.equal(transport.requests.length, 0);
});

test("availability maps a helper disconnect during the lookup to the same retryable 503", async () => {
    const { transport, op } = setup();
    transport.failure = new PrivateApiTransportError("outcome_unknown", "private transport detail");

    const response = await executeOperation(
        op,
        { input: { address: "user@example.com" }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "imessage_availability_unavailable");
    assert.equal(response.error?.retryable, true);
    assert.equal(response.error?.message, "iMessage availability lookup is temporarily unavailable");
    assert.equal(JSON.stringify(response).includes("private transport detail"), false);
    assert.equal(transport.requests.length, 1);
});

test("availability: a helper-side error surfaces as a 500 envelope", async () => {
    const { transport, op } = setup();
    transport.response = { error: "IDS query failed" };

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assertGenericInternalError(r, ["IDS query failed"]);
});

test("availability validates only bounded email or canonical E.164 input", async () => {
    const { op } = setup();
    for (const input of [
        {},
        { address: "" },
        { address: "5551234567" },
        { address: "+0123456789" },
        { address: "+1" + "2".repeat(15) },
        { address: "not-an-email" },
        { address: `${"a".repeat(245)}@example.com` }
    ]) {
        const response = await executeOperation(op, { input, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 400);
    }
});

test("availability applies per-source and global fixed-window limits before dispatch", async () => {
    let now = 10_000;
    const gate = new FixedWindowIMessageAvailabilityAdmissionGate({
        maxPerSource: 1,
        maxGlobally: 2,
        windowMs: 1_000,
        maxSources: 2,
        maxActive: 1,
        now: () => now
    });
    const { transport, op } = setup(true, gate);
    transport.response = { extra: { available: true } };

    const invoke = (rateLimitKey: string) =>
        executeOperation(
            op,
            { input: { address: "user@example.com" }, credential: "pw", rateLimitKey },
            ctx,
            auth
        );

    assert.equal((await invoke("source-a")).status, 200);
    const perSourceRejected = await invoke("source-a");
    assert.equal(perSourceRejected.status, 503);
    assert.equal(perSourceRejected.error?.type, "imessage_availability_capacity");
    assert.equal(perSourceRejected.error?.retryable, true);
    assert.equal(perSourceRejected.error?.message, "iMessage availability lookup capacity is temporarily exhausted");
    assert.equal((await invoke("source-b")).status, 200);
    assert.equal((await invoke("source-c")).status, 503, "the global window rejects a new source");
    assert.equal(transport.requests.length, 2, "rejected lookups never reach the helper");

    now += 1_000;
    assert.equal((await invoke("source-a")).status, 200, "a new fixed window restores capacity");
    assert.equal(transport.requests.length, 3);
});

test("availability rejects excess active work without dispatching and releases the slot", async () => {
    const gate = new FixedWindowIMessageAvailabilityAdmissionGate({
        maxPerSource: 10,
        maxGlobally: 2,
        windowMs: 1_000,
        maxSources: 2,
        maxActive: 1,
        now: () => 10_000
    });
    const { transport, op } = setup(true, gate);
    let resolveResponse!: (response: TransportResponse) => void;
    transport.responsePromise = new Promise(resolve => {
        resolveResponse = resolve;
    });
    const dispatched = new Promise<void>(resolve => {
        transport.onSend = resolve;
    });

    const first = executeOperation(
        op,
        { input: { address: "first@example.com" }, credential: "pw", rateLimitKey: "source-a" },
        ctx,
        auth
    );
    await dispatched;

    const rejected = await executeOperation(
        op,
        { input: { address: "second@example.com" }, credential: "pw", rateLimitKey: "source-b" },
        ctx,
        auth
    );
    assert.equal(rejected.status, 503);
    assert.equal(rejected.error?.type, "imessage_availability_capacity");
    assert.equal(transport.requests.length, 1, "the rejected lookup did not dispatch");

    resolveResponse({ extra: { available: true } });
    assert.equal((await first).status, 200);
    transport.responsePromise = undefined;
    transport.response = { extra: { available: true } };
    assert.equal(
        (
            await executeOperation(
                op,
                { input: { address: "third@example.com" }, credential: "pw", rateLimitKey: "source-b" },
                ctx,
                auth
            )
        ).status,
        200,
        "settlement releases the active slot"
    );
    assert.equal(transport.requests.length, 2);
});

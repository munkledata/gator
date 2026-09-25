import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { buildIMessageAccountOperations } from "../src/api/operations/imessageAccountOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import {
    HelperIMessageAccountStatusReader
} from "../src/private-api/IMessageAccountStatusReader";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

const silent = createConsoleLogger("imessage-account-status-test", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    timeoutMs?: number;
    response: TransportResponse = {};
    failure?: Error;

    async send(request: TransportRequest, timeoutMs?: number): Promise<TransportResponse> {
        this.requests.push(request);
        this.timeoutMs = timeoutMs;
        if (this.failure) throw this.failure;
        return this.response;
    }
    isConnected(): boolean { return this.connected; }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

const HELPER_ACCOUNT: Record<string, unknown> = {
    apple_id: "user@example.invalid",
    account_name: "Example User",
    active_alias: "+15551234567",
    aliases: [{ Alias: "+15551234567", privateMetadata: "DO_NOT_RETURN" }, { Alias: "user@example.invalid" }],
    vetted_aliases: [{ Alias: "+15551234567", privateMetadata: "DO_NOT_RETURN" }],
    login_status_message: "Connected",
    sms_forwarding_enabled: true,
    sms_forwarding_capable: true,
    future_private_value: "DO_NOT_RETURN"
};

function setup(enabled = true) {
    const transport = new FakeTransport();
    const reader = new HelperIMessageAccountStatusReader(transport, enabled);
    const operation = buildIMessageAccountOperations({ accountStatus: reader })[0]!;
    return { transport, reader, operation };
}

test("account status has its own authenticated, query-free personal-data read operation", () => {
    const { operation } = setup();
    assert.equal(operation.name, "imessage-account-status");
    assert.equal(operation.method, "GET");
    assert.equal(operation.path, "/api/v1/imessage/account/status");
    assert.equal(operation.auth, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.deepEqual(operation.deviceScopes, ["personal-data:read"]);
    assert.ok(operation.outputSchema);
});

test("account status HTTP route authenticates first and rejects query parameters", async () => {
    const { transport, operation } = setup();
    transport.response = { extra: HELPER_ACCOUNT };
    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), {
        logger: silent,
        auth: { password: "pw" }
    });
    try {
        const unauthenticated = await app.inject({ method: "GET", url: operation.path });
        assert.equal(unauthenticated.statusCode, 401);
        const withQuery = await app.inject({
            method: "GET",
            url: `${operation.path}?unused=private`,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(withQuery.statusCode, 400);
        assert.deepEqual(transport.requests, []);
        const success = await app.inject({
            method: "GET",
            url: operation.path,
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(success.statusCode, 200);
        assert.equal(success.json().data.appleId, "user@example.invalid");
        assert.equal(transport.requests.length, 1);
    } finally {
        await app.close();
    }
});

test("account status sends only the fixed read command and allowlists a bounded camelCase result", async () => {
    const { transport, operation } = setup();
    transport.response = { extra: HELPER_ACCOUNT };

    const result = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(result.status, 200);
    assert.deepEqual(transport.requests, [{ action: "get-account-info", data: {} }]);
    assert.equal(transport.timeoutMs, 5_000);
    assert.deepEqual(result.data, {
        appleId: "user@example.invalid",
        displayName: "Example User",
        activeAlias: "+15551234567",
        aliases: ["+15551234567", "user@example.invalid"],
        vettedAliases: ["+15551234567"],
        loginStatusMessage: "Connected"
    });
    assert.equal(JSON.stringify(result).includes("DO_NOT_RETURN"), false);
    assert.equal(JSON.stringify(result).includes("sms_forwarding"), false);
});

test("account status returns explicit nulls and empty arrays for a signed-out helper reply", async () => {
    const { transport, operation } = setup();
    transport.response = {
        extra: {
            apple_id: null,
            account_name: null,
            active_alias: null,
            aliases: [],
            vetted_aliases: [],
            login_status_message: null
        }
    };
    const result = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, {
        appleId: null,
        displayName: null,
        activeAlias: null,
        aliases: [],
        vettedAliases: [],
        loginStatusMessage: null
    });
});

test("account status fails closed before dispatch when disabled or disconnected", async () => {
    for (const [enabled, connected] of [[false, true], [true, false]] as const) {
        const { transport, reader, operation } = setup(enabled);
        transport.connected = connected;
        assert.equal(reader.isConnected(), false);
        const result = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(result.status, 503);
        assert.equal(result.error?.type, "imessage_account_status_unavailable");
        assert.deepEqual(transport.requests, []);
    }
});

test("account status rejects missing, nested, malformed, and oversized replies without reflecting values", async () => {
    const canary = "PRIVATE_ACCOUNT_METADATA_CANARY_72ad";
    const malformed: TransportResponse[] = [
        {},
        { data: HELPER_ACCOUNT },
        { extra: { ...HELPER_ACCOUNT, aliases: [{ NotAlias: canary }] } },
        { extra: { ...HELPER_ACCOUNT, aliases: Array.from({ length: 33 }, () => "a@example.invalid") } },
        { extra: { ...HELPER_ACCOUNT, apple_id: canary.repeat(100) } },
        { extra: { ...HELPER_ACCOUNT, vetted_aliases: [null] } }
    ];
    for (const response of malformed) {
        const { transport, operation } = setup();
        transport.response = response;
        const result = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(result.status, 500);
        assert.equal(result.error?.type, "internal_error");
        assert.equal(JSON.stringify(result).includes(canary), false);
    }
});

test("account status hides helper and transport error text behind its fixed unavailable response", async () => {
    const canary = "PRIVATE_ACCOUNT_ERROR_CANARY_5bb2";
    for (const helperError of [true, false]) {
        const { transport, operation } = setup();
        if (helperError) transport.response = { error: canary };
        else transport.failure = new Error(canary);
        const result = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(result.status, 503);
        assert.equal(result.error?.type, "imessage_account_status_unavailable");
        assert.equal(JSON.stringify(result).includes(canary), false);
    }
});

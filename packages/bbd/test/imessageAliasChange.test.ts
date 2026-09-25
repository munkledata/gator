import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { buildIMessageAliasOperations } from "../src/api/operations/imessageAliasOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { HelperIMessageAliasChanger } from "../src/private-api/IMessageAliasChanger";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const silent = createConsoleLogger("imessage-alias-change-test", { level: "fatal" });
const context = { logger: silent };
const auth = { password: "pw" };
const TARGET = "other@example.invalid";

function account(activeAlias: string | null, vettedAliases = ["current@example.invalid", TARGET]): TransportResponse {
    return {
        extra: {
            apple_id: "user@example.invalid",
            account_name: "Example User",
            active_alias: activeAlias,
            aliases: vettedAliases.map(alias => ({ Alias: alias })),
            vetted_aliases: vettedAliases.map(alias => ({ Alias: alias })),
            login_status_message: "Connected"
        }
    };
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    replies: TransportResponse[] = [];
    mutationFailure?: Error;

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        if (request.action === "modify-active-alias" && this.mutationFailure) throw this.mutationFailure;
        return this.replies.shift() ?? {};
    }
    isConnected(): boolean { return this.connected; }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

function setup(enabled = true) {
    const transport = new FakeTransport();
    const changer = new HelperIMessageAliasChanger(transport, enabled);
    const operation = buildIMessageAliasOperations({ aliasChanger: changer })[0]!;
    return { transport, changer, operation };
}

async function invoke(operation: ReturnType<typeof setup>["operation"], alias: string) {
    return executeOperation(operation, { input: { alias }, credential: "pw" }, context, auth);
}

test("alias change is an authenticated, query-free write operation separate from broad iCloud", async () => {
    const { transport, operation } = setup();
    assert.equal(operation.path, "/api/v1/imessage/account/alias");
    assert.equal(operation.method, "POST");
    assert.equal(operation.auth, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.deepEqual(operation.deviceScopes, ["messages:write"]);

    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), { logger: silent, auth });
    try {
        const unauthenticated = await app.inject({ method: "POST", url: operation.path, payload: { alias: TARGET } });
        assert.equal(unauthenticated.statusCode, 401);
        const query = await app.inject({
            method: "POST",
            url: `${operation.path}?alias=${encodeURIComponent(TARGET)}`,
            headers: { authorization: "Bearer pw" },
            payload: { alias: TARGET }
        });
        assert.equal(query.statusCode, 400);
        assert.deepEqual(transport.requests, []);
    } finally {
        await app.close();
    }
});

test("alias change is default-off or disconnected before dispatch", async () => {
    for (const [enabled, connected] of [[false, true], [true, false]] as const) {
        const { transport, changer, operation } = setup(enabled);
        transport.connected = connected;
        assert.equal(changer.isConnected(), false);
        const response = await invoke(operation, TARGET);
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "imessage_alias_change_unavailable");
        assert.deepEqual(transport.requests, []);
    }
});

test("alias change rejects invalid and unvetted aliases without mutation", async () => {
    for (const alias of ["", "a".repeat(255), "€".repeat(171), "bad\nvalue", "bad\u0085value"]) {
        const { transport, operation } = setup();
        const response = await invoke(operation, alias);
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "validation");
        assert.deepEqual(transport.requests, []);
    }
    const { transport, operation } = setup();
    const canary = "unvetted-private-canary@example.invalid";
    transport.replies = [account("current@example.invalid")];
    const response = await invoke(operation, canary);
    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "imessage_alias_not_vetted");
    assert.deepEqual(transport.requests.map(request => request.action), ["get-account-info"]);
    assert.equal(JSON.stringify(response).includes(canary), false);
});

test("alias change uses one fixed mutation and proves the result with a fresh readback", async () => {
    const { transport, operation } = setup();
    transport.replies = [account("current@example.invalid"), {}, account(TARGET)];
    const response = await invoke(operation, TARGET);
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { activeAlias: TARGET });
    assert.deepEqual(transport.requests, [
        { action: "get-account-info", data: {} },
        { action: "modify-active-alias", data: { alias: TARGET } },
        { action: "get-account-info", data: {} }
    ]);
});

test("an already active vetted alias is returned without dispatching a mutation", async () => {
    const { transport, operation } = setup();
    transport.replies = [account(TARGET)];
    const response = await invoke(operation, TARGET);
    assert.equal(response.status, 200);
    assert.deepEqual(transport.requests.map(request => request.action), ["get-account-info"]);
});

test("lost ACK, helper error, and readback mismatch are non-retryable unknown outcomes", async () => {
    const canary = "PRIVATE_HELPER_ERROR_CANARY";
    for (const scenario of ["lost-ack", "helper-error", "readback-mismatch"] as const) {
        const { transport, operation } = setup();
        if (scenario === "lost-ack") {
            transport.replies = [account("current@example.invalid")];
            transport.mutationFailure = new PrivateApiTransportError("outcome_unknown", canary);
        } else if (scenario === "helper-error") {
            transport.replies = [account("current@example.invalid"), { error: canary }];
        } else {
            transport.replies = [account("current@example.invalid"), {}, account("current@example.invalid")];
        }
        const response = await invoke(operation, TARGET);
        assert.equal(response.status, 409);
        assert.equal(response.error?.type, "imessage_alias_outcome_unknown");
        assert.equal(response.error?.retryable, false);
        assert.equal(JSON.stringify(response).includes(canary), false);
    }
});

test("a transport-proven no-dispatch failure remains retryable unavailable", async () => {
    const { transport, operation } = setup();
    transport.replies = [account("current@example.invalid")];
    transport.mutationFailure = new PrivateApiTransportError("not_dispatched", "private text");
    const response = await invoke(operation, TARGET);
    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "imessage_alias_change_unavailable");
    assert.equal(response.error?.retryable, true);
    assert.equal(JSON.stringify(response).includes("private text"), false);
});

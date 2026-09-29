import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { HelperIMessageUnsendSender } from "../src/private-api/IMessageUnsendSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-unsend-action-test", { level: "fatal" });
const chatGuid = "iMessage;-;+15551234567";
const messageGuid = "recent-own-text-guid";

class DisabledBroadTransport implements PrivateApiTransport {
    requests: TransportRequest[] = [];

    send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return Promise.reject(new PrivateApiTransportError("not_dispatched", "broad transport is disabled"));
    }

    isConnected(): boolean {
        return false;
    }

    onEvent(): void {}

    stop(): Promise<void> {
        return Promise.resolve();
    }
}

function setup(eligible = true) {
    const broad = new DisabledBroadTransport();
    const unsendRequests: TransportRequest[] = [];
    const unsend = new HelperIMessageUnsendSender(
        {
            isConnected: () => true,
            send: async request => {
                unsendRequests.push(request);
                return { identifier: messageGuid };
            }
        },
        true
    );
    const sender = new MessageSender(
        broad,
        new AppleScriptFallback({ run: async () => "" }, logger),
        logger
    );
    const operations = buildActionOperations({
        sender,
        imessageUnsend: unsend,
        now: () => 1_800_000_000_000,
        chatReader: {
            getChatByGuid: guid =>
                guid === chatGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
            getParticipants: () => new Map(),
            isMessageEligibleForUnsend: (candidateChat, candidateMessage, now) =>
                eligible &&
                candidateChat === chatGuid &&
                candidateMessage === messageGuid &&
                now === 1_800_000_000_000
        }
    });
    return {
        broad,
        unsendRequests,
        operation: operations.find(candidate => candidate.name === "unsend-message")!
    };
}

test("unsend route uses only the dedicated exact-guid helper command", async () => {
    const fixture = setup();
    const response = await executeOperation(
        fixture.operation,
        { input: { guid: messageGuid, chatGuid, partIndex: 0 }, credential: "pw" },
        { logger },
        { password: "pw" }
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { unsent: true, guid: messageGuid });
    assert.deepEqual(fixture.unsendRequests, [
        {
            action: "unsend-narrow-message",
            data: { chatGuid, messageGuid, partIndex: 0 }
        }
    ]);
    assert.deepEqual(fixture.broad.requests, [], "the retired generic unsend transport stays disconnected");
});

test("unsend route rejects ineligible, widened, and boolean-part requests before helper dispatch", async () => {
    const ineligible = setup(false);
    const invalid = await executeOperation(
        ineligible.operation,
        { input: { guid: messageGuid, chatGuid }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "imessage_unsend_invalid_target");
    assert.deepEqual(ineligible.unsendRequests, []);

    for (const input of [
        { guid: messageGuid, chatGuid, partIndex: false },
        { guid: messageGuid, chatGuid, partIndex: 0, reason: "not admitted" }
    ]) {
        const widened = setup();
        const response = await executeOperation(
            widened.operation,
            { input, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.equal(response.status, 400);
        assert.deepEqual(widened.unsendRequests, []);
    }
});

test("unsend route keeps RCS explicitly unsupported before any iMessage dispatch", async () => {
    const fixture = setup();
    const response = await executeOperation(
        fixture.operation,
        { input: { guid: messageGuid, chatGuid: "rcs;-;conversation" }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "unsupported_rcs_action");
    assert.deepEqual(fixture.unsendRequests, []);
    assert.deepEqual(fixture.broad.requests, []);
});

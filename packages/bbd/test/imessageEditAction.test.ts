import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { HelperIMessageEditSender } from "../src/private-api/IMessageEditSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-edit-action-test", { level: "fatal" });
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
    const editRequests: TransportRequest[] = [];
    const edit = new HelperIMessageEditSender(
        {
            isConnected: () => true,
            send: async request => {
                editRequests.push(request);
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
        imessageEdit: edit,
        now: () => 1_800_000_000_000,
        chatReader: {
            getChatByGuid: guid =>
                guid === chatGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
            getParticipants: () => new Map(),
            isMessageEligibleForEdit: (candidateChat, candidateMessage, now) =>
                eligible &&
                candidateChat === chatGuid &&
                candidateMessage === messageGuid &&
                now === 1_800_000_000_000
        }
    });
    return {
        broad,
        editRequests,
        operation: operations.find(candidate => candidate.name === "edit-message")!
    };
}

test("edit route uses only the dedicated exact-guid helper command", async () => {
    const fixture = setup();
    const response = await executeOperation(
        fixture.operation,
        {
            input: { guid: messageGuid, chatGuid, editedText: "Corrected text", partIndex: 0 },
            credential: "pw"
        },
        { logger },
        { password: "pw" }
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { guid: messageGuid, viaPrivateApi: true });
    assert.deepEqual(fixture.editRequests, [
        {
            action: "edit-narrow-message",
            data: {
                chatGuid,
                messageGuid,
                editedMessage: "Corrected text",
                backwardsCompatibilityMessage: "Corrected text",
                partIndex: 0
            }
        }
    ]);
    assert.deepEqual(fixture.broad.requests, [], "the retired generic edit transport stays disconnected");
});

test("edit route rejects ineligible and widened requests before helper dispatch", async () => {
    const ineligible = setup(false);
    const invalid = await executeOperation(
        ineligible.operation,
        { input: { guid: messageGuid, chatGuid, editedText: "Corrected text" }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "imessage_edit_invalid_target");
    assert.deepEqual(ineligible.editRequests, []);

    const widened = setup();
    const widenedResponse = await executeOperation(
        widened.operation,
        {
            input: {
                guid: messageGuid,
                chatGuid,
                editedText: "Corrected text",
                backwardsCompatText: "different legacy content"
            },
            credential: "pw"
        },
        { logger },
        { password: "pw" }
    );
    assert.equal(widenedResponse.status, 400);
    assert.deepEqual(widened.editRequests, []);

    const coercedPart = setup();
    const coercedPartResponse = await executeOperation(
        coercedPart.operation,
        {
            input: { guid: messageGuid, chatGuid, editedText: "Corrected text", partIndex: false },
            credential: "pw"
        },
        { logger },
        { password: "pw" }
    );
    assert.equal(coercedPartResponse.status, 400);
    assert.deepEqual(coercedPart.editRequests, []);
});

test("edit route keeps RCS explicitly unsupported before any iMessage dispatch", async () => {
    const fixture = setup();
    const response = await executeOperation(
        fixture.operation,
        {
            input: { guid: messageGuid, chatGuid: "rcs;-;conversation", editedText: "Corrected text" },
            credential: "pw"
        },
        { logger },
        { password: "pw" }
    );
    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "unsupported_rcs_action");
    assert.deepEqual(fixture.editRequests, []);
    assert.deepEqual(fixture.broad.requests, []);
});

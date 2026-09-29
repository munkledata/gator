import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { HelperIMessageRemoteDeleteSender } from "../src/private-api/IMessageRemoteDeleteSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-remote-delete-action-test", { level: "fatal" });
const messageGuid = "whole-message-guid";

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

function setup(options: {
    chatGuid?: string;
    style?: 43 | 45;
    service?: string;
    hasMessage?: boolean;
    response?: TransportResponse;
} = {}) {
    const chatGuid = options.chatGuid ?? "iMessage;-;+15551234567";
    const broad = new DisabledBroadTransport();
    const remoteDeleteRequests: TransportRequest[] = [];
    const remoteDelete = new HelperIMessageRemoteDeleteSender(
        {
            isConnected: () => true,
            send: async request => {
                remoteDeleteRequests.push(request);
                return options.response ?? { identifier: messageGuid, data: { deleted: true } };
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
        imessageRemoteDelete: remoteDelete,
        chatReader: {
            getChatByGuid: guid =>
                guid === chatGuid
                    ? {
                          ROWID: 1,
                          guid,
                          service_name: options.service ?? "iMessage",
                          style: options.style ?? 45
                      }
                    : undefined,
            getParticipants: () => new Map(),
            hasMessageInChat: (candidateChat, candidateMessage) =>
                (options.hasMessage ?? true) && candidateChat === chatGuid && candidateMessage === messageGuid
        }
    });
    return {
        broad,
        chatGuid,
        remoteDeleteRequests,
        operation: operations.find(candidate => candidate.name === "remote-delete-message")!
    };
}

test("remote-delete route removes one exact whole message in one-to-one and group iMessage chats", async t => {
    for (const target of [
        { name: "one-to-one", chatGuid: "iMessage;-;+15551234567", style: 45 as const },
        { name: "group", chatGuid: "iMessage;+;group-guid", style: 43 as const }
    ]) {
        await t.test(target.name, async () => {
            const fixture = setup(target);
            assert.equal(fixture.operation.method, "POST");
            assert.equal(fixture.operation.path, "/api/v1/message/:guid/remote-delete");
            assert.equal(fixture.operation.restOnly, true);
            assert.equal(fixture.operation.rejectHttpQuery, true);
            assert.equal(fixture.operation.rejectHttpBodyPathParams, true);
            assert.equal(fixture.operation.auth, true);

            const response = await executeOperation(
                fixture.operation,
                { input: { guid: messageGuid, chatGuid: target.chatGuid }, credential: "pw" },
                { logger },
                { password: "pw" }
            );

            assert.equal(response.status, 200);
            assert.deepEqual(response.data, { deleted: true, guid: messageGuid });
            assert.deepEqual(fixture.remoteDeleteRequests, [
                {
                    action: "delete-narrow-whole-message",
                    data: { chatGuid: target.chatGuid, messageGuid }
                }
            ]);
            assert.deepEqual(fixture.broad.requests, [], "legacy part/chat deletion stays disconnected");
        });
    }
});

test("remote-delete route rejects part fields and unproven targets before helper dispatch", async () => {
    for (const fixture of [setup({ hasMessage: false }), setup({ service: "SMS" })]) {
        const response = await executeOperation(
            fixture.operation,
            { input: { guid: messageGuid, chatGuid: fixture.chatGuid }, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "imessage_remote_delete_invalid_target");
        assert.deepEqual(fixture.remoteDeleteRequests, []);
    }

    const widened = setup();
    const response = await executeOperation(
        widened.operation,
        { input: { guid: messageGuid, chatGuid: widened.chatGuid, partIndex: 0 }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(response.status, 400);
    assert.deepEqual(widened.remoteDeleteRequests, []);
});

test("remote-delete route exposes post-dispatch uncertainty as non-retryable", async () => {
    const fixture = setup({
        response: { error: "remote delete outcome unknown", extra: { dispatchState: "outcome_unknown" } }
    });
    const response = await executeOperation(
        fixture.operation,
        { input: { guid: messageGuid, chatGuid: fixture.chatGuid }, credential: "pw" },
        { logger },
        { password: "pw" }
    );

    assert.equal(response.status, 409);
    assert.equal(response.error?.type, "imessage_remote_delete_outcome_unknown");
    assert.equal(response.error?.retryable, false);
    assert.equal(fixture.remoteDeleteRequests.length, 1);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender } from "../src/messaging/MessageSender";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import {
    HelperIMessageGroupRenameSender,
    IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES,
    IMessageGroupRenameInvalidTargetError,
    IMessageGroupRenameOutcomeUnknownError,
    IMessageGroupRenameRejectedError,
    IMessageGroupRenameUnavailableError,
    type IMessageGroupRenameSender
} from "../src/private-api/IMessageGroupRenameSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-group-rename-test", { level: "fatal" });
const chatGuid = "iMessage;+;chat-group-identifier";
const validInput = { chatGuid, displayName: "Weekend plans" };

class DisabledBroadTransport implements PrivateApiTransport {
    requests: TransportRequest[] = [];
    send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return Promise.reject(new PrivateApiTransportError("not_dispatched", "broad transport disabled"));
    }
    isConnected(): boolean {
        return false;
    }
    onEvent(): void {}
    stop(): Promise<void> {
        return Promise.resolve();
    }
}

test("narrow group rename emits only the exact helper frame and readback", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageGroupRenameSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: chatGuid, extra: { displayName: validInput.displayName } };
            }
        },
        true
    );

    assert.deepEqual(await sender.renameGroup(validInput), {
        guid: chatGuid,
        displayName: validInput.displayName
    });
    assert.deepEqual(requests, [
        {
            request: {
                action: "rename-narrow-group",
                data: { chatGuid, newName: validInput.displayName }
            },
            timeoutMs: 5_000
        }
    ]);
});

test("narrow group rename rejects widened or malformed input before dispatch", async t => {
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "one-to-one chat", input: { ...validInput, chatGuid: "iMessage;-;+15551234567" } },
        { name: "service-agnostic group", input: { ...validInput, chatGuid: "any;+;group" } },
        { name: "blank name", input: { ...validInput, displayName: "  " } },
        { name: "control in name", input: { ...validInput, displayName: "bad\nname" } },
        {
            name: "oversized name",
            input: { ...validInput, displayName: "a".repeat(IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES + 1) }
        },
        { name: "extra participant", input: { ...validInput, participant: "+15550000000" } }
    ];
    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageGroupRenameSender(
                {
                    isConnected: () => true,
                    send: async () => {
                        calls += 1;
                        return { identifier: chatGuid, extra: { displayName: validInput.displayName } };
                    }
                },
                true
            );
            await assert.rejects(
                () => sender.renameGroup(fixture.input as typeof validInput),
                IMessageGroupRenameInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("narrow group rename distinguishes unavailable, rejected, and ambiguous outcomes", async () => {
    let response: TransportResponse = { error: "definite rejection" };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageGroupRenameSender(
        {
            isConnected: () => true,
            send: async () => {
                calls += 1;
                if (failure) throw failure;
                return response;
            }
        },
        true
    );
    await assert.rejects(sender.renameGroup(validInput), IMessageGroupRenameRejectedError);
    response = { error: "group rename dispatch outcome unknown" };
    await assert.rejects(sender.renameGroup(validInput), IMessageGroupRenameOutcomeUnknownError);
    response = { identifier: chatGuid, extra: { displayName: "Wrong name" } };
    await assert.rejects(sender.renameGroup(validInput), IMessageGroupRenameOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.renameGroup(validInput), IMessageGroupRenameUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.renameGroup(validInput), IMessageGroupRenameOutcomeUnknownError);
    assert.equal(calls, 5);
});

function buildRenameOperation(
    sender: IMessageGroupRenameSender,
    idempotency: IdempotencyCache<unknown> = new IdempotencyCache()
) {
    const broad = new DisabledBroadTransport();
    const operations = buildActionOperations({
        sender: new MessageSender(broad, new AppleScriptFallback({ run: async () => "" }, logger), logger),
        imessageGroupRename: sender,
        idempotency,
        chatReader: {
            getChatByGuid: guid =>
                guid === chatGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 43 } : undefined,
            getParticipants: () => new Map()
        }
    });
    return {
        broad,
        operation: operations.find(candidate => candidate.name === "rename-imessage-group")!
    };
}

test("group rename route proves the exact group, deduplicates, and bypasses broad mutation", async () => {
    const requests: TransportRequest[] = [];
    const sender = new HelperIMessageGroupRenameSender(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: chatGuid, extra: { displayName: validInput.displayName } };
            }
        },
        true
    );
    const fixture = buildRenameOperation(sender);
    const input = { guid: chatGuid, displayName: validInput.displayName, tempGuid: "rename-attempt-1" };
    const first = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    const replay = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { renamed: true, guid: chatGuid, displayName: validInput.displayName });
    assert.deepEqual(replay.data, first.data);
    assert.deepEqual(requests, [
        { action: "rename-narrow-group", data: { chatGuid, newName: validInput.displayName } }
    ]);
    assert.deepEqual(fixture.broad.requests, []);
});

test("group rename success survives the production durable ledger without storing the group name", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-group-rename-idempotency-"));
    let calls = 0;
    const sender: IMessageGroupRenameSender = {
        isConnected: () => true,
        renameGroup: async input => {
            calls += 1;
            return { guid: input.chatGuid, displayName: input.displayName };
        }
    };
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    const input = { guid: chatGuid, displayName: validInput.displayName, tempGuid: "rename-durable" };
    try {
        const first = await executeOperation(
            buildRenameOperation(sender, runtime.send).operation,
            { input, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.deepEqual(first.data, { renamed: true, guid: chatGuid, displayName: validInput.displayName });
        assert.equal(calls, 1);

        runtime.close();
        runtime = undefined;
        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await executeOperation(
                buildRenameOperation(sender, reopened.send).operation,
                { input, credential: "pw" },
                { logger },
                { password: "pw" }
            );
            assert.deepEqual(replay.data, first.data);
            assert.equal(calls, 1, "a durable replay must not rename the group twice");
            assert.equal(
                fs.readFileSync(path.join(directory, "send-idempotency.db")).includes(validInput.displayName),
                false
            );
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("group rename route retains an ambiguous outcome and never dispatches it again", async () => {
    let calls = 0;
    const fixture = buildRenameOperation({
        isConnected: () => true,
        renameGroup: async () => {
            calls += 1;
            throw new IMessageGroupRenameOutcomeUnknownError();
        }
    });
    const input = { guid: chatGuid, displayName: validInput.displayName, tempGuid: "rename-unknown" };
    const first = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    const replay = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(first.status, 500);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(first.error?.retryable, false);
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(calls, 1);
});

test("group rename route rejects a mismatched adapter acknowledgement without replay", async () => {
    let calls = 0;
    const fixture = buildRenameOperation({
        isConnected: () => true,
        renameGroup: async () => {
            calls += 1;
            return { guid: chatGuid, displayName: "A different name" };
        }
    });
    const input = { guid: chatGuid, displayName: validInput.displayName, tempGuid: "rename-mismatch" };
    const first = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    const replay = await executeOperation(
        fixture.operation,
        { input, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(calls, 1);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { HelperIMessageGroupNameClearSender } from "../src/private-api/IMessageGroupNameClearSender";
import {
    DISABLED_IMESSAGE_RESTORED_FEATURES,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

// POST /api/v1/chat/:guid/rename/clear (FP-006). All chats here are synthetic.
const silent = createConsoleLogger("group-name-clear-route", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const GROUP = "iMessage;+;chat-group-clear";
const ANY_GROUP = "any;+;chat-group-clear";

class FakeTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    constructor(
        private readonly reply: (request: TransportRequest) => TransportResponse | Promise<TransportResponse>
    ) {}
    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return this.reply(request);
    }
    isConnected(): boolean {
        return true;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

const nameClearOnly: IMessageRestoredFeatureGate = {
    acceptsAnyGroupPrefix: () => true,
    isEnabled: feature => feature === "supports_imessage_group_name_clear"
};

/** chat.db as an iMessage group (style 43), a one-to-one chat (45), an SMS group, or nothing. */
type ChatShape = "group" | "direct" | "sms-group" | "missing";

function fixture(
    gate: IMessageRestoredFeatureGate,
    options: {
        reply?: (request: TransportRequest) => TransportResponse | Promise<TransportResponse>;
        chat?: ChatShape;
    } = {}
) {
    const transport = new FakeTransport(
        options.reply ?? (request => ({ identifier: (request.data as { chatGuid: string }).chatGuid }))
    );
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback({ run: async () => "" } as never, silent),
        silent,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { gate, groupNameClear: new HelperIMessageGroupNameClearSender(transport, gate) }
    );
    const shape = options.chat ?? "group";
    const chatReader = {
        getChatByGuid: (guid: string) =>
            shape === "missing"
                ? undefined
                : {
                      ROWID: 1,
                      guid,
                      service_name: shape === "sms-group" ? "SMS" : "iMessage",
                      style: shape === "direct" ? 45 : 43
                  },
        getParticipants: () => new Map<number, Record<string, unknown>[]>()
    };
    const operations = buildActionOperations({
        sender,
        chatReader,
        // A durable ledger, as production uses.
        idempotency: new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(
                path.join(fs.mkdtempSync(path.join(os.tmpdir(), "name-clear-ledger-")), "send.sqlite")
            )
        })
    } as Parameters<typeof buildActionOperations>[0]);
    const operation = operations.find(candidate => candidate.name === "clear-imessage-group-name")!;
    const run = (input: Record<string, unknown>) => executeOperation(operation, { input, credential: "pw" }, ctx, auth);
    return { transport, run };
}

test("removing a group name answers {cleared, guid} and sends one exact helper command", async () => {
    for (const guid of [GROUP, ANY_GROUP]) {
        const { transport, run } = fixture(nameClearOnly);
        const answer = await run({ guid, tempGuid: `clear-${guid}` });
        assert.equal(answer.status, 200, JSON.stringify(answer));
        assert.deepEqual(answer.data, { cleared: true, guid });
        assert.deepEqual(transport.requests, [{ action: "clear-narrow-group-name", data: { chatGuid: guid } }]);
    }
});

test("a replayed removal answers again without asking the helper twice", async () => {
    const { transport, run } = fixture(nameClearOnly);
    const first = await run({ guid: GROUP, tempGuid: "clear-once" });
    const replay = await run({ guid: GROUP, tempGuid: "clear-once" });
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200, JSON.stringify(replay));
    assert.deepEqual(replay.data, { cleared: true, guid: GROUP });
    assert.equal(transport.requests.length, 1);
});

test("with the switch off, removal is a retryable 503 and nothing reaches the helper", async () => {
    const offs: IMessageRestoredFeatureGate[] = [
        DISABLED_IMESSAGE_RESTORED_FEATURES,
        { acceptsAnyGroupPrefix: () => true, isEnabled: feature => feature === "supports_imessage_group_edit" }
    ];
    for (const gate of offs) {
        const { transport, run } = fixture(gate);
        const answer = await run({ guid: GROUP, tempGuid: "clear-off" });
        assert.equal(answer.status, 503, JSON.stringify(answer));
        assert.equal(answer.error?.type, "imessage_group_name_clear_unavailable");
        assert.equal(answer.error?.retryable, true);
        assert.deepEqual(transport.requests, []);
    }
});

test("only an exact existing iMessage group is a removal target", async t => {
    const cases: Array<{ name: string; guid: string; chat?: ChatShape }> = [
        { name: "a one-to-one guid", guid: "iMessage;-;+15550000000" },
        { name: "an SMS-prefixed guid", guid: "SMS;+;chat-group-clear" },
        { name: "a group missing from chat.db", guid: GROUP, chat: "missing" },
        { name: "a group stored as one-to-one", guid: GROUP, chat: "direct" },
        { name: "an SMS group", guid: ANY_GROUP, chat: "sms-group" }
    ];
    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const { transport, run } = fixture(nameClearOnly, entry.chat ? { chat: entry.chat } : {});
            const answer = await run({ guid: entry.guid, tempGuid: `clear-${entry.name}` });
            assert.equal(answer.status, 400, JSON.stringify(answer));
            assert.equal(answer.error?.type, "imessage_group_name_clear_invalid_target");
            assert.deepEqual(transport.requests, []);
        });
    }
});

test("the route takes only the group and a temporary guid", async () => {
    const { transport, run } = fixture(nameClearOnly);
    for (const input of [
        { guid: GROUP },
        { guid: GROUP, tempGuid: "clear-extra", displayName: "" },
        { guid: GROUP, tempGuid: "" }
    ]) {
        const answer = await run(input);
        assert.equal(answer.status, 400, JSON.stringify(input));
    }
    assert.deepEqual(transport.requests, []);
});

test("a helper refusal is a definite 409; an unknown outcome is a 409 that is never sent again", async () => {
    const refused = fixture(nameClearOnly, { reply: () => ({ error: "group name clear is unavailable" }) });
    const refusal = await refused.run({ guid: GROUP, tempGuid: "clear-refused" });
    assert.equal(refusal.status, 409);
    assert.equal(refusal.error?.type, "imessage_group_name_clear_rejected");

    const unknown = fixture(nameClearOnly, { reply: () => ({ error: "group name clear dispatch outcome unknown" }) });
    const first = await unknown.run({ guid: GROUP, tempGuid: "clear-unknown" });
    assert.equal(first.status, 409);
    assert.equal(first.error?.type, "imessage_group_name_clear_outcome_unknown");
    assert.equal(first.error?.retryable, false);
    const replay = await unknown.run({ guid: GROUP, tempGuid: "clear-unknown" });
    assert.notEqual(replay.status, 200, "an unknown outcome is never turned into a success later");
    assert.equal(unknown.transport.requests.length, 1, "the same attempt is never dispatched twice");
});

test("an acknowledgement for another group is an unknown outcome, not a success", async () => {
    const { transport, run } = fixture(nameClearOnly, { reply: () => ({ identifier: "iMessage;+;another-group" }) });
    const answer = await run({ guid: GROUP, tempGuid: "clear-mismatch" });
    assert.equal(answer.status, 409);
    assert.equal(answer.error?.type, "imessage_group_name_clear_outcome_unknown");
    assert.equal(transport.requests.length, 1);
});

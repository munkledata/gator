import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { GROUP_CREATE_CHAT_DB_WAIT_MS } from "../src/api/operations/chatOperations";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { HelperIMessageAvailabilityReader } from "../src/private-api/IMessageAvailabilityReader";
import { HelperIMessageGroupCreateSender } from "../src/private-api/IMessageGroupCreateSender";
import {
    DISABLED_IMESSAGE_RESTORED_FEATURES,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

// POST /api/v1/chat/new-group (FP-006). Synthetic people only: reserved +1 555 numbers and an
// example.invalid email.
const silent = createConsoleLogger("group-create-route", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const ADDRESSES = ["+15550000001", "+15550000002", "ada@example.invalid"];
const MESSAGE = "Hello, group";
const GROUP_GUID = "iMessage;+;chat-new-group";
const MESSAGE_GUID = "1a2b3c4d-1111-4222-8333-444455556666";

type Reply = (request: TransportRequest) => TransportResponse | Promise<TransportResponse>;

class FakeTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    connected = true;
    constructor(private readonly reply: Reply) {}
    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return this.reply(request);
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

const createOnly: IMessageRestoredFeatureGate = {
    acceptsAnyGroupPrefix: () => true,
    isEnabled: feature => feature === "supports_imessage_group_create"
};

/** Everyone is reachable and the helper makes a new group, unless a test says otherwise. */
const defaultReply =
    (unreachable: ReadonlySet<string> = new Set()): Reply =>
    request => {
        if (request.action === "check-imessage-availability") {
            const address = (request.data as { address: string }).address;
            return { extra: { available: !unreachable.has(address) } };
        }
        return { identifier: GROUP_GUID, extra: { messageGuid: MESSAGE_GUID, existing: false } };
    };

function fixture(
    options: {
        gate?: IMessageRestoredFeatureGate;
        reply?: Reply;
        /** How many chat.db reads miss the new group before it appears; Infinity means it never does. */
        chatDbMisses?: number;
        durableLedger?: boolean;
    } = {}
) {
    const gate = options.gate ?? createOnly;
    const transport = new FakeTransport(options.reply ?? defaultReply());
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
        { gate, groupCreate: new HelperIMessageGroupCreateSender(transport, gate) }
    );
    let misses = options.chatDbMisses ?? 0;
    const chatReads: string[] = [];
    const chatReader = {
        getChatByGuid: (guid: string) => {
            chatReads.push(guid);
            if (misses > 0) {
                misses -= 1;
                return undefined;
            }
            return { ROWID: 7, guid, service_name: "iMessage", style: 43 };
        },
        getParticipants: () => new Map<number, Record<string, unknown>[]>()
    };
    const idempotency =
        options.durableLedger === false
            ? new IdempotencyCache<SendResult>()
            : new IdempotencyCache<SendResult>({
                  persistence: new SqliteIdempotencyStore<SendResult>(
                      path.join(fs.mkdtempSync(path.join(os.tmpdir(), "group-create-ledger-")), "send.sqlite")
                  )
              });
    const operations = buildActionOperations({
        sender,
        chatReader,
        idempotency,
        imessageAvailability: new HelperIMessageAvailabilityReader(transport)
    } as Parameters<typeof buildActionOperations>[0]);
    const operation = operations.find(candidate => candidate.name === "create-imessage-group")!;
    const run = (input: Record<string, unknown>) => executeOperation(operation, { input, credential: "pw" }, ctx, auth);
    const actions = () => transport.requests.map(request => request.action);
    return { transport, run, actions, chatReads };
}

const validInput = (tempGuid: string) => ({ addresses: ADDRESSES, message: MESSAGE, tempGuid });

test("a new group answers {guid, messageGuid, existing} after checking every person first", async () => {
    const { transport, run, actions } = fixture();
    const answer = await run(validInput("create-1"));
    assert.equal(answer.status, 200, JSON.stringify(answer));
    assert.deepEqual(answer.data, { guid: GROUP_GUID, messageGuid: MESSAGE_GUID, existing: false });
    assert.deepEqual(actions(), [
        "check-imessage-availability",
        "check-imessage-availability",
        "check-imessage-availability",
        "create-narrow-imessage-group"
    ]);
    assert.deepEqual(
        transport.requests.slice(0, 3).map(request => (request.data as { address: string }).address),
        ADDRESSES
    );
    assert.deepEqual(transport.requests[3]!.data, { addresses: ADDRESSES, message: MESSAGE });
});

test("a person who cannot get iMessage stops the create before anything is sent, and is not named", async () => {
    const { run, actions } = fixture({ reply: defaultReply(new Set(["+15550000002"])) });
    const answer = await run(validInput("create-unreachable"));
    assert.equal(answer.status, 409, JSON.stringify(answer));
    assert.equal(answer.error?.type, "imessage_group_create_recipient_unavailable");
    assert.equal(answer.error?.retryable, false);
    assert.doesNotMatch(JSON.stringify(answer), /5550000002|example\.invalid/);
    assert.deepEqual(actions(), ["check-imessage-availability", "check-imessage-availability"]);
});

test("a failing availability check or a missing switch is a retryable 503 with nothing sent", async t => {
    await t.test("the availability check fails", async () => {
        const { run, actions } = fixture({
            reply: request => {
                if (request.action === "check-imessage-availability") {
                    throw new PrivateApiTransportError("outcome_unknown", "helper timed out");
                }
                return defaultReply()(request);
            }
        });
        const answer = await run(validInput("create-availability-down"));
        assert.equal(answer.status, 503, JSON.stringify(answer));
        assert.equal(answer.error?.type, "imessage_group_create_unavailable");
        assert.deepEqual(actions(), ["check-imessage-availability"]);
    });
    for (const gate of [
        DISABLED_IMESSAGE_RESTORED_FEATURES,
        {
            acceptsAnyGroupPrefix: () => true,
            isEnabled: (feature: string) => feature === "supports_imessage_group_name_clear"
        }
    ] as IMessageRestoredFeatureGate[]) {
        await t.test("the switch is off", async () => {
            const { run, actions } = fixture({ gate });
            const answer = await run(validInput("create-off"));
            assert.equal(answer.status, 503, JSON.stringify(answer));
            assert.equal(answer.error?.type, "imessage_group_create_unavailable");
            assert.equal(answer.error?.retryable, true);
            assert.deepEqual(actions(), []);
        });
    }
});

test("an invalid roster or message is a typed 400 with nothing sent", async t => {
    const cases: Array<{ name: string; input: Record<string, unknown>; type?: string }> = [
        {
            name: "unsorted people",
            input: { addresses: ["+15550000002", "+15550000001"], message: MESSAGE },
            type: "imessage_group_create_invalid_target"
        },
        {
            name: "the same person twice",
            input: { addresses: ["Ada@example.invalid", "ada@example.invalid"], message: MESSAGE },
            type: "imessage_group_create_invalid_target"
        },
        {
            name: "an address that is not canonical",
            input: { addresses: ["+15550000001", "5550000002"], message: MESSAGE },
            type: "imessage_group_create_invalid_target"
        },
        {
            name: "a blank message",
            input: { addresses: ADDRESSES, message: "  " },
            type: "imessage_group_create_invalid_target"
        },
        { name: "one person", input: { addresses: ["+15550000001"], message: MESSAGE } },
        { name: "an extra field", input: { addresses: ADDRESSES, message: MESSAGE, service: "SMS" } }
    ];
    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const { run, actions } = fixture();
            const answer = await run({ ...entry.input, tempGuid: `create-${entry.name}` });
            assert.equal(answer.status, 400, JSON.stringify(answer));
            if (entry.type) assert.equal(answer.error?.type, entry.type);
            assert.deepEqual(actions(), []);
        });
    }
});

test("a repeated create answers the same group again without asking the helper twice", async () => {
    const { run, actions } = fixture();
    const first = await run(validInput("create-twice"));
    const replay = await run(validInput("create-twice"));
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200, JSON.stringify(replay));
    assert.deepEqual(replay.data, first.data);
    assert.equal(actions().filter(action => action === "create-narrow-imessage-group").length, 1);
});

test("an unknown outcome is a 409 that is answered again, never sent again", async () => {
    const { run, actions } = fixture({
        reply: request =>
            request.action === "check-imessage-availability"
                ? { extra: { available: true } }
                : { error: "group create dispatch outcome unknown", extra: { dispatchState: "outcome_unknown" } }
    });
    const first = await run(validInput("create-unknown"));
    assert.equal(first.status, 409, JSON.stringify(first));
    assert.equal(first.error?.type, "imessage_group_create_outcome_unknown");
    assert.equal(first.error?.retryable, false);
    const replay = await run(validInput("create-unknown"));
    assert.equal(replay.status, 409, JSON.stringify(replay));
    assert.equal(replay.error?.type, "imessage_group_create_outcome_unknown");
    assert.equal(actions().filter(action => action === "create-narrow-imessage-group").length, 1);
});

test("a helper refusal is a definite 409 and the same attempt may be tried again", async () => {
    let refuse = true;
    const { run, actions } = fixture({
        reply: request => {
            if (request.action === "check-imessage-availability") return { extra: { available: true } };
            if (refuse)
                return { error: "group create target could not be proved", extra: { dispatchState: "not_dispatched" } };
            return { identifier: GROUP_GUID, extra: { messageGuid: MESSAGE_GUID, existing: true } };
        }
    });
    const refusal = await run(validInput("create-refused"));
    assert.equal(refusal.status, 409, JSON.stringify(refusal));
    assert.equal(refusal.error?.type, "imessage_group_create_rejected");
    refuse = false;
    const retry = await run(validInput("create-refused"));
    assert.equal(retry.status, 200, JSON.stringify(retry));
    assert.deepEqual(retry.data, { guid: GROUP_GUID, messageGuid: MESSAGE_GUID, existing: true });
    assert.equal(actions().filter(action => action === "create-narrow-imessage-group").length, 2);
});

test("the answer waits for chat.db to show the group, so the app's next read finds it", async () => {
    const { run, chatReads } = fixture({ chatDbMisses: 3 });
    const started = Date.now();
    const answer = await run(validInput("create-wait"));
    assert.equal(answer.status, 200, JSON.stringify(answer));
    assert.deepEqual(chatReads, [GROUP_GUID, GROUP_GUID, GROUP_GUID, GROUP_GUID]);
    assert.ok(Date.now() - started >= 250, "it polled until the fourth read found the group");
});

test("a group chat.db never shows still answers success after the bounded wait", async () => {
    const { run, chatReads } = fixture({ chatDbMisses: Number.POSITIVE_INFINITY });
    const started = Date.now();
    const answer = await run(validInput("create-never-stored"));
    const waited = Date.now() - started;
    assert.equal(answer.status, 200, JSON.stringify(answer));
    assert.deepEqual(answer.data, { guid: GROUP_GUID, messageGuid: MESSAGE_GUID, existing: false });
    assert.ok(waited >= GROUP_CREATE_CHAT_DB_WAIT_MS, `waited ${waited} ms`);
    assert.ok(waited < GROUP_CREATE_CHAT_DB_WAIT_MS + 2_000, `waited ${waited} ms`);
    assert.ok(chatReads.length > 10);
});

test("without a durable retry ledger, nothing is checked or sent", async () => {
    const { run, actions } = fixture({ durableLedger: false });
    const answer = await run(validInput("create-no-ledger"));
    assert.equal(answer.status, 503, JSON.stringify(answer));
    assert.equal(answer.error?.type, "idempotency_persistence_unavailable");
    assert.deepEqual(actions(), []);
});

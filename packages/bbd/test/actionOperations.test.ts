import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
    ACTION_OPERATION_ERROR_CAPABILITIES,
    buildActionOperations,
    buildMentionParts,
    UNSUPPORTED_RCS_ACTION_ERRORS
} from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { generateOpenApi } from "../src/api/openapi";
import { OperationRegistry } from "../src/api/registry";
import { MessageSender } from "../src/messaging/MessageSender";
import { RcsSendError } from "../src/rcs/RcsSender";
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import type { SendResult } from "../src/messaging/MessageSender";
import {
    RcsMediaDispatchGate,
    SecureBufferedAttachmentStager,
    UploadConcurrencyGate
} from "../src/api/attachmentUploadRoutes";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";
import { HelperIMessageReadStateSender } from "../src/private-api/IMessageReadStateSender";
import { HelperIMessageTypingSender } from "../src/private-api/IMessageTypingSender";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: "GUID-1" };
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

class UnknownOutcomeTransport extends FakeTransport {
    override async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        throw new PrivateApiTransportError("outcome_unknown", "helper acknowledgement was lost");
    }
}

class FakeRunner implements AppleScriptRunner {
    calls: { args: readonly string[] }[] = [];
    async run(_script: string, args: readonly string[]): Promise<string> {
        this.calls.push({ args });
        return "";
    }
}

// Minimal chat reader: one known chat with a single participant, for the group-mutation
// read-back. Unknown guids return undefined (→ NotFoundError → 404).
const fakeOneToOneGuid = "iMessage;-;+15551234567";
const fakeChatReader = {
    getChatByGuid(guid: string) {
        if (guid === "c") return { ROWID: 1, guid: "c", display_name: "Group" };
        if (guid === fakeOneToOneGuid) {
            return { ROWID: 2, guid, service_name: "iMessage", style: 45 };
        }
        return undefined;
    },
    getParticipants(rowIds: number[]) {
        const m = new Map<number, Record<string, unknown>[]>();
        if (rowIds.includes(1)) m.set(1, [{ ROWID: 10, id: "+15551234567" }]);
        return m;
    }
};

function setup(connected = true) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const runner = new FakeRunner();
    const attachmentStager = new FakeAttachmentStager();
    const sender = new MessageSender(
        transport, new AppleScriptFallback(runner, silent), silent, attachmentStager,
        undefined, undefined, new HelperIMessageReactionSender(transport)
    );
    const list = buildActionOperations({
        sender,
        imessageReadState: new HelperIMessageReadStateSender(transport, true),
        chatReader: fakeChatReader
    });
    return { transport, runner, attachmentStager, by: (n: string) => list.find(o => o.name === n)! };
}

const EXAMPLED_ACTION_NAMES = [
    "send-message",
    "new-chat",
    "send-attachment",
    "send-contact",
    "send-reaction",
    "start-typing",
    "mark-chat-read"
] as const;

test("supported action results have runtime response contracts and examples", () => {
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const exampled = operations.filter(operation => EXAMPLED_ACTION_NAMES.includes(
        operation.name as (typeof EXAMPLED_ACTION_NAMES)[number]
    ));

    assert.equal(exampled.length, EXAMPLED_ACTION_NAMES.length);
    assert.ok(exampled.every(operation => operation.outputSchema));
    assert.ok(exampled.every(operation => (operation.examples?.length ?? 0) > 0));

    const sendMessageOutput = operations.find(operation => operation.name === "send-message")!.outputSchema;
    assert.equal(
        sendMessageOutput.safeParse({
            guid: "message-guid",
            viaPrivateApi: false,
            clientAttemptGeneration: 1
        }).success,
        false
    );
    assert.equal(
        sendMessageOutput.safeParse({
            guid: "message-guid",
            viaPrivateApi: true,
            attemptGuid: "00000000-0000-4000-8000-000000000000"
        }).success,
        false
    );
    const newChatOutput = operations.find(operation => operation.name === "new-chat")!.outputSchema;
    assert.equal(
        newChatOutput.safeParse({
            guid: "RCS;-;conversation",
            attemptGuid: "00000000-0000-4000-8000-000000000001"
        }).success,
        false
    );

    const retired = operations.filter(operation =>
        Object.hasOwn(UNSUPPORTED_RCS_ACTION_ERRORS, operation.name)
    );
    assert.ok(retired.every(operation => operation.outputSchema));
    assert.ok(retired.every(operation => operation.examples === undefined));
});

test("unsupported RCS actions publish exact runtime and OpenAPI contracts", () => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Unsupported RCS action contracts",
        version: "1.0.0"
    }) as Record<string, any>;
    const inventoriedNames = Object.keys(UNSUPPORTED_RCS_ACTION_ERRORS).sort();
    const namesPublishingUnsupportedRcs = operations
        .filter(operation => operation.errors?.some(error => error.type === "unsupported_rcs_action"))
        .map(operation => operation.name)
        .sort();
    assert.deepEqual(
        namesPublishingUnsupportedRcs,
        inventoriedNames,
        "every unsupported RCS action is present in the exact error inventory"
    );

    for (const [name, expectedError] of Object.entries(UNSUPPORTED_RCS_ACTION_ERRORS)) {
        const operation = operations.find(candidate => candidate.name === name);
        assert.ok(operation);
        assert.deepEqual(
            operation.errors?.filter(error => error.type === "unsupported_rcs_action"),
            [expectedError],
            `${name} publishes its exact unsupported RCS error`
        );
        const path = operation.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        const documented = document.paths[path][operation.method.toLowerCase()];
        assert.deepEqual(
            documented.responses["400"].content["application/json"].examples.unsupported_rcs_action.value,
            {
                status: 400,
                message: "Bad Request",
                error: {
                    message: expectedError.exampleMessage,
                    type: "unsupported_rcs_action",
                    retryable: false
                }
            }
        );
    }
});

test("unsupported RCS mutations fail before iMessage dispatch when the bridge is disabled or unwired", async () => {
    type UnsupportedMutationName = Exclude<
        keyof typeof UNSUPPORTED_RCS_ACTION_ERRORS,
        "stop-typing" | "mark-chat-unread"
    >;
    const rcsGuid = "rcs;-;unsupported-mutation";
    const ordinaryChatGuid = "iMessage;-;ordinary-chat";
    const cases = [
        {
            label: "edit by chat guid",
            name: "edit-message",
            input: { guid: "ordinary-message", chatGuid: rcsGuid, editedText: "changed" }
        },
        {
            label: "edit by message guid",
            name: "edit-message",
            input: { guid: "rcs-message", chatGuid: ordinaryChatGuid, editedText: "changed" }
        },
        {
            label: "unsend by chat guid",
            name: "unsend-message",
            input: { guid: "ordinary-message", chatGuid: rcsGuid }
        },
        {
            label: "unsend by message guid",
            name: "unsend-message",
            input: { guid: "rcs-message", chatGuid: ordinaryChatGuid }
        },
        { label: "rename", name: "rename-chat", input: { guid: rcsGuid, displayName: "Changed" } },
        {
            label: "participant update",
            name: "update-participant",
            input: { guid: rcsGuid, action: "add", address: "+15551234567" }
        },
        { label: "leave", name: "leave-chat", input: { guid: rcsGuid } },
        { label: "remove group icon", name: "remove-group-icon", input: { guid: rcsGuid } },
        { label: "delete chat", name: "delete-chat", input: { guid: rcsGuid } },
        {
            label: "delete message by chat guid",
            name: "delete-message",
            input: { guid: "ordinary-message", chatGuid: rcsGuid }
        },
        {
            label: "delete message by message guid",
            name: "delete-message",
            input: { guid: "rcs-message", chatGuid: ordinaryChatGuid }
        }
    ] as const satisfies ReadonlyArray<{
        label: string;
        name: UnsupportedMutationName;
        input: Record<string, unknown>;
    }>;
    assert.deepEqual(
        [...new Set(cases.map(item => item.name))].sort(),
        Object.keys(UNSUPPORTED_RCS_ACTION_ERRORS)
            .filter(name => name !== "stop-typing" && name !== "mark-chat-unread")
            .sort(),
        "every inventoried unsupported mutation has a pre-dispatch runtime case"
    );

    type RcsDeps = Pick<Parameters<typeof buildActionOperations>[0], "rcsSender" | "rcsEnabled">;
    const disabledSender = {} as NonNullable<RcsDeps["rcsSender"]>;
    const configurations: ReadonlyArray<{ label: string; deps: RcsDeps }> = [
        { label: "unwired", deps: {} },
        { label: "disabled", deps: { rcsSender: disabledSender, rcsEnabled: () => false } }
    ];

    for (const configuration of configurations) {
        const transport = new FakeTransport();
        const runner = new FakeRunner();
        const sender = new MessageSender(
            transport,
            new AppleScriptFallback(runner, silent),
            silent,
            new FakeAttachmentStager()
        );
        const operations = buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            ...configuration.deps
        });

        for (const item of cases) {
            const operation = operations.find(candidate => candidate.name === item.name);
            assert.ok(operation);
            const response = await executeOperation(operation, { input: item.input, credential: "pw" }, ctx, auth);
            assert.equal(response.status, 400, `${configuration.label} ${item.label} rejects RCS`);
            assert.equal(response.error?.type, "unsupported_rcs_action");
            assert.equal(response.error?.retryable, false);
            assert.equal(response.error?.message, "This action is not supported for RCS.");
        }

        assert.deepEqual(transport.requests, [], `${configuration.label} RCS mutations never reach the helper`);
        assert.deepEqual(runner.calls, [], `${configuration.label} RCS mutations never reach AppleScript`);
    }
});

test("lowercase RCS chat selectors cannot fall through to iMessage or idempotency", async () => {
    const chatGuid = "rcs;-;lowercase-selector";
    const transport = new FakeTransport();
    const runner = new FakeRunner();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(runner, silent),
        silent,
        new FakeAttachmentStager()
    );
    let idempotencyCalls = 0;
    const idempotency = {
        run: async () => {
            idempotencyCalls += 1;
            throw new Error("an unavailable lowercase RCS target must not reserve idempotency");
        }
    } as unknown as NonNullable<Parameters<typeof buildActionOperations>[0]["idempotency"]>;
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    const cases = [
        { name: "send-message", input: { chatGuid, text: "hello", tempGuid: "lowercase-text" } },
        {
            name: "send-reaction",
            input: { chatGuid, messageGuid: "rcs-message", reactionType: "love" }
        },
        { name: "start-typing", input: { guid: chatGuid } },
        { name: "mark-chat-read", input: { guid: chatGuid } }
    ];

    for (const item of cases) {
        const operation = operations.find(candidate => candidate.name === item.name);
        assert.ok(operation);
        const response = await executeOperation(operation, { input: item.input, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 503, `${item.name} classifies lowercase RCS before dispatch`);
        assert.equal(response.error?.type, "rcs_unavailable");
        assert.equal(response.error?.retryable, true);
    }

    assert.equal(idempotencyCalls, 0);
    assert.deepEqual(transport.requests, []);
    assert.deepEqual(runner.calls, []);
});

test("RCS availability, bridge and idempotency capabilities stay declared in runtime and OpenAPI contracts", () => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const operationByName = new Map(operations.map(operation => [operation.name, operation]));
    const sharedContracts = [
        {
            status: 503,
            type: "rcs_unavailable",
            retryable: true,
            message: "The RCS bridge is temporarily unavailable. Try again in a moment.",
            capability: "rcsUnavailable"
        },
        {
            status: 503,
            type: "bridge_unavailable",
            retryable: true,
            message: "the RCS bridge is restarting — retry shortly",
            capability: "bridgeUnavailable"
        },
        {
            status: 400,
            type: "idempotency_key_invalid",
            retryable: false,
            message: "the idempotency key is invalid",
            capability: "idempotency"
        },
        {
            status: 409,
            type: "idempotency_key_reused",
            retryable: false,
            message: "the idempotency key was already used for a different request",
            capability: "idempotency"
        },
        {
            status: 503,
            type: "idempotency_capacity_exhausted",
            retryable: true,
            message: "idempotency capacity is temporarily exhausted",
            capability: "idempotency"
        },
        {
            status: 503,
            type: "idempotency_persistence_unavailable",
            retryable: true,
            message: "idempotency persistence is temporarily unavailable",
            capability: "idempotency"
        },
        {
            status: 500,
            type: "idempotency_outcome_unknown",
            retryable: false,
            message: "the original send outcome is unknown; the same idempotency key was not dispatched again",
            capability: "idempotency"
        }
    ] as const;
    const sharedTypes: ReadonlySet<string> = new Set(sharedContracts.map(contract => contract.type));
    const inventoriedNames = Object.keys(ACTION_OPERATION_ERROR_CAPABILITIES).sort();
    const namesPublishingSharedErrors = operations
        .filter(operation => operation.errors?.some(error => error.type && sharedTypes.has(error.type)))
        .map(operation => operation.name)
        .sort();
    assert.deepEqual(
        namesPublishingSharedErrors,
        inventoriedNames,
        "every operation publishing a helper error must be present in the capability inventory"
    );

    const openApi = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Action contract inventory",
        version: "1.0.0"
    }) as Record<string, any>;

    for (const name of Object.keys(ACTION_OPERATION_ERROR_CAPABILITIES) as Array<
        keyof typeof ACTION_OPERATION_ERROR_CAPABILITIES
    >) {
        const capabilities = ACTION_OPERATION_ERROR_CAPABILITIES[name];
        const operation = operationByName.get(name);
        assert.ok(operation, `capability inventory references a real action operation: ${name}`);
        const expected = sharedContracts.filter(contract => capabilities[contract.capability]);
        const declared = new Map(operation.errors?.map(error => [`${error.status}:${error.type}`, error]));
        const path = operation.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        const documented = openApi.paths[path][operation.method.toLowerCase()];

        for (const contract of expected) {
            const key = `${contract.status}:${contract.type}`;
            assert.equal(declared.get(key)?.retryable, contract.retryable, `${name} declares ${key}`);
            assert.deepEqual(
                documented.responses[String(contract.status)].content["application/json"].examples[contract.type].value,
                {
                    status: contract.status,
                    message:
                        contract.status === 400
                            ? "Bad Request"
                            : contract.status === 409
                              ? "Conflict"
                              : contract.status === 500
                                ? "Server Error"
                                : "Service Unavailable",
                    error: {
                        type: contract.type,
                        message: contract.message,
                        retryable: contract.retryable
                    }
                },
                `${name} documents ${key}`
            );
        }
    }
});

test("a malformed action acknowledgement is contained without logging its payload", async () => {
    const canary = "private malformed action payload";
    const sender = {
        sendText: async () => ({ guid: "", viaPrivateApi: true, privateText: canary })
    } as unknown as MessageSender;
    const operation = buildActionOperations({ sender, chatReader: fakeChatReader })
        .find(item => item.name === "send-message")!;
    const logs: string[] = [];

    const response = await executeOperation(
        operation,
        { input: { chatGuid: "c", text: "hi" }, credential: "pw" },
        {
            logger: createConsoleLogger("action-contract-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            })
        },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /send-message.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

test("send-message routes to the Private API and returns the GUID", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-message");
});

test("classic reaction and retained edit / unsend / read map to the right actions; typing stays gated", async () => {
    const { transport, by } = setup();
    await executeOperation(by("send-reaction"), { input: {
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love", partIndex: 0
    }, credential: "pw" }, ctx, auth);
    const start = await executeOperation(by("start-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    const stop = await executeOperation(by("stop-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(start.status, 400);
    assert.equal(stop.status, 400);
    await executeOperation(
        by("mark-chat-read"),
        { input: { guid: fakeOneToOneGuid }, credential: "pw" },
        ctx,
        auth
    );
    await executeOperation(by("edit-message"), { input: { guid: "m", chatGuid: "c", editedText: "new" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("unsend-message"), { input: { guid: "m", chatGuid: "c" }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-narrow-reaction", "mark-chat-read", "edit-message", "unsend-message"]
    );
});

test("typing routes use only the narrow helper for an exact existing one-to-one iMessage chat", async () => {
    const broadTransport = new FakeTransport();
    broadTransport.connected = false;
    const typingTransport = new FakeTransport();
    const sender = new MessageSender(
        broadTransport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const knownGuid = "iMessage;-;+15551234567";
    const operations = buildActionOperations({
        sender,
        imessageTyping: new HelperIMessageTypingSender(typingTransport, true),
        chatReader: {
            getChatByGuid: guid => guid === knownGuid
                ? { ROWID: 1, guid, service_name: "iMessage", style: 45 }
                : undefined,
            getParticipants: () => new Map()
        }
    });
    const by = (name: string) => operations.find(operation => operation.name === name)!;
    const disabled = buildActionOperations({
        sender,
        chatReader: {
            getChatByGuid: guid => guid === knownGuid
                ? { ROWID: 1, guid, service_name: "iMessage", style: 45 }
                : undefined,
            getParticipants: () => new Map()
        }
    }).find(operation => operation.name === "start-typing")!;
    const unavailable = await executeOperation(disabled, { input: { guid: knownGuid }, credential: "pw" }, ctx, auth);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "imessage_typing_unavailable");
    const start = await executeOperation(by("start-typing"), { input: { guid: knownGuid }, credential: "pw" }, ctx, auth);
    const stop = await executeOperation(by("stop-typing"), { input: { guid: knownGuid }, credential: "pw" }, ctx, auth);
    assert.equal(start.status, 200);
    assert.deepEqual(start.data, { typing: true });
    assert.equal(stop.status, 200);
    assert.deepEqual(stop.data, { typing: false });
    assert.deepEqual(typingTransport.requests, [
        { action: "start-typing", data: { chatGuid: knownGuid } },
        { action: "stop-typing", data: { chatGuid: knownGuid } }
    ]);
    assert.deepEqual(broadTransport.requests, []);

    for (const guid of ["iMessage;+;group", "iMessage;-;+15550000000", "SMS;-;+15551234567"]) {
        const rejected = await executeOperation(by("start-typing"), { input: { guid }, credential: "pw" }, ctx, auth);
        assert.equal(rejected.status, 400);
        assert.equal(rejected.error?.type, "imessage_typing_invalid_target");
    }
    assert.equal(typingTransport.requests.length, 2);
});

test("read-state routes use only the narrow helper for an exact existing one-to-one iMessage chat", async () => {
    const broadTransport = new FakeTransport();
    const readStateTransport = new FakeTransport();
    const sender = new MessageSender(
        broadTransport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const knownGuid = "iMessage;-;+15551234567";
    const wrongServiceGuid = "iMessage;-;+15550000001";
    const groupStyleGuid = "iMessage;-;+15550000002";
    const chatReader = {
        getChatByGuid: (guid: string) => {
            if (guid === knownGuid) return { ROWID: 1, guid, service_name: "iMessage", style: 45 };
            if (guid === wrongServiceGuid) return { ROWID: 2, guid, service_name: "SMS", style: 45 };
            if (guid === groupStyleGuid) return { ROWID: 3, guid, service_name: "iMessage", style: 43 };
            return undefined;
        },
        getParticipants: () => new Map<number, Record<string, unknown>[]>()
    };
    const operations = buildActionOperations({
        sender,
        imessageReadState: new HelperIMessageReadStateSender(readStateTransport, true),
        chatReader
    });
    const by = (name: string) => operations.find(operation => operation.name === name)!;
    const disabled = buildActionOperations({ sender, chatReader }).find(
        operation => operation.name === "mark-chat-read"
    )!;

    const unavailable = await executeOperation(
        disabled,
        { input: { guid: knownGuid }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "imessage_read_state_unavailable");

    const read = await executeOperation(
        by("mark-chat-read"),
        { input: { guid: knownGuid }, credential: "pw" },
        ctx,
        auth
    );
    const unread = await executeOperation(
        by("mark-chat-unread"),
        { input: { guid: knownGuid }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(read.status, 200);
    assert.deepEqual(read.data, { read: true });
    assert.equal(unread.status, 200);
    assert.deepEqual(unread.data, { unread: true });
    assert.deepEqual(readStateTransport.requests, [
        { action: "mark-chat-read", data: { chatGuid: knownGuid } },
        { action: "mark-chat-unread", data: { chatGuid: knownGuid } }
    ]);
    assert.deepEqual(broadTransport.requests, []);

    for (const guid of [
        "iMessage;+;group",
        "iMessage;-;+15550000000",
        "SMS;-;+15551234567",
        wrongServiceGuid,
        groupStyleGuid
    ]) {
        const rejected = await executeOperation(
            by("mark-chat-read"),
            { input: { guid }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(rejected.status, 400);
        assert.equal(rejected.error?.type, "imessage_read_state_invalid_target");
    }
    assert.equal(readStateTransport.requests.length, 2);

    const unavailablePreflight = buildActionOperations({
        sender,
        imessageReadState: new HelperIMessageReadStateSender(readStateTransport, true),
        chatReader: {
            getChatByGuid: () => {
                throw new Error("private chat.db detail");
            },
            getParticipants: () => new Map<number, Record<string, unknown>[]>()
        }
    }).find(operation => operation.name === "mark-chat-read")!;
    const preflightFailure = await executeOperation(
        unavailablePreflight,
        { input: { guid: knownGuid }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(preflightFailure.status, 503);
    assert.equal(preflightFailure.error?.type, "imessage_read_state_unavailable");
    assert.equal(readStateTransport.requests.length, 2, "a failed chat.db preflight never dispatches");
});

test("send-reaction rejects iMessage emoji tapbacks before helper dispatch", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "emoji", reactionEmoji: "🎉", partIndex: 0 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
    assert.equal(transport.requests.length, 0);
});

test("send-reaction rejects an emoji tapback with no glyph (400)", async () => {
    const { by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "c", messageGuid: "m", reactionType: "emoji" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
});

test("send-reaction rejects a glyph on a classic tapback (400) — no silent override", async () => {
    const { by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "c", messageGuid: "m", reactionType: "love", reactionEmoji: "🎉" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
});

test("group management maps to the right helper actions and returns the updated chat", async () => {
    const { transport, by } = setup();
    const rn = await executeOperation(by("rename-chat"), { input: { guid: "c", displayName: "New" }, credential: "pw" }, ctx, auth);
    assert.equal(rn.status, 200);
    const renamedChat = rn.data as { chat: { guid: string; participants: { address: string }[] } };
    assert.equal(renamedChat.chat.guid, "c");
    assert.deepEqual(renamedChat.chat.participants.map(participant => participant.address), ["+15551234567"]);

    const add = await executeOperation(by("update-participant"), { input: { guid: "c", action: "add", address: "+15550001111" }, credential: "pw" }, ctx, auth);
    assert.equal(add.status, 200);
    const rm = await executeOperation(by("update-participant"), { input: { guid: "c", action: "remove", address: "+15550001111" }, credential: "pw" }, ctx, auth);
    assert.equal(rm.status, 200);

    const lv = await executeOperation(by("leave-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(lv.status, 200);
    assert.equal((lv.data as { left: boolean }).left, true);

    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["set-display-name", "add-participant", "remove-participant", "leave-chat"]
    );
});

test("group mutations contain malformed chat read-back without logging chat data", async () => {
    const canary = "MALFORMED_GROUP_CHAT_CANARY";
    const malformedChatReader = {
        getChatByGuid: () => ({ ROWID: 1, guid: "c", display_name: canary, style: Number.NaN }),
        getParticipants: () => new Map([[1, [{ id: "+15551234567" }]]])
    };
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: malformedChatReader });
    const logs: string[] = [];
    const logger = createConsoleLogger("group-chat-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });
    const cases = [
        { name: "rename-chat", input: { guid: "c", displayName: "New" } },
        { name: "update-participant", input: { guid: "c", action: "add", address: "+15550001111" } }
    ] as const;

    for (const item of cases) {
        const operation = operations.find(candidate => candidate.name === item.name)!;
        assert.ok(operation.outputSchema, `${item.name} has a runtime response contract`);
        assert.equal(operation.examples, undefined, `${item.name} does not publish an impossible success example`);

        const response = await executeOperation(
            operation,
            { input: item.input, credential: "pw" },
            { logger },
            auth
        );

        assert.equal(response.status, 500);
        assert.equal(response.data, undefined);
        assert.equal(response.error?.type, "contract_violation");
        assert.equal(response.error?.message, "operation returned an invalid response");
    }

    assert.deepEqual(transport.requests.map(request => request.action), ["set-display-name", "add-participant"]);
    assert.equal(logs.length, 2);
    assert.match(logs[0]!, /rename-chat.*output schema/);
    assert.match(logs[1]!, /update-participant.*output schema/);
    assert.ok(logs.every(line => !line.includes(canary)));
});

test("group mutation on an unknown chat is a 404", async () => {
    const { by } = setup();
    const r = await executeOperation(by("rename-chat"), { input: { guid: "nope", displayName: "x" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 404);
});

test("update-participant rejects a bad action", async () => {
    const { by } = setup();
    const r = await executeOperation(by("update-participant"), { input: { guid: "c", action: "banana", address: "a" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});

test("fidelity actions fail cleanly when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(by("send-reaction"), { input: {
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love", partIndex: 0
    }, credential: "pw" }, ctx, auth);
    assertGenericInternalError(r, ["reaction helper is unavailable"]);
});

test("send-message falls back to AppleScript for plain text when not connected", async () => {
    const { runner, by } = setup(false);
    const r = await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
    assert.deepEqual(runner.calls[0]!.args, ["c", "hi"]);
});

test("action operations require auth and validate input", async () => {
    const { by, transport } = setup();
    assert.equal((await executeOperation(by("send-message"), { input: { chatGuid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("send-reaction"), { input: { chatGuid: "c" }, credential: "pw" }, ctx, auth)).status, 400);
    const oversizedTempGuid = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "c", text: "hello", tempGuid: "é".repeat(129) }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(oversizedTempGuid.status, 400);
    assert.equal(oversizedTempGuid.error?.type, "idempotency_key_invalid");
    assert.equal(transport.requests.length, 0, "invalid tempGuid must fail before message dispatch");
    const unboundGeneration = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "c", text: "hello", clientAttemptGeneration: 1 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(unboundGeneration.status, 400);
    assert.equal(unboundGeneration.error?.type, "idempotency_key_invalid");
    assert.equal(transport.requests.length, 0, "an unbound retry generation must fail before dispatch");
    assert.equal(
        (
            await executeOperation(
                by("send-message"),
                { input: { chatGuid: "c", text: "hello", tempGuid: "" }, credential: "pw" },
                ctx,
                auth
            )
        ).status,
        200,
        "an empty compatibility tempGuid remains equivalent to an omitted one"
    );
});

// --- Feature B: @mentions via send-multipart ---

test("buildMentionParts splits text around two mentions into gap + mention runs", () => {
    // "Hey @Alice and @Bob!"  — indices: @Alice = [4,10), @Bob = [15,19)
    const text = "Hey @Alice and @Bob!";
    const parts = buildMentionParts(text, [
        { start: 4, length: 6, address: "+15550001111" },
        { start: 15, length: 4, address: "bob@example.com" }
    ]);
    assert.deepEqual(parts, [
        { partIndex: 0, text: "Hey " },
        { partIndex: 0, text: "@Alice", mention: "+15550001111" },
        { partIndex: 0, text: " and " },
        { partIndex: 0, text: "@Bob", mention: "bob@example.com" },
        { partIndex: 0, text: "!" }
    ]);
});

test("buildMentionParts sorts by start and skips empty gaps (mention at index 0)", () => {
    // Mention at the very start (no leading gap) + out-of-order input.
    const parts = buildMentionParts("@Bob hi @Alice", [
        { start: 8, length: 6, address: "alice@x.com" },
        { start: 0, length: 4, address: "+1999" }
    ]);
    assert.deepEqual(parts, [
        { partIndex: 0, text: "@Bob", mention: "+1999" },
        { partIndex: 0, text: " hi " },
        { partIndex: 0, text: "@Alice", mention: "alice@x.com" }
    ]);
});

test("send-message WITH mentions routes to send-multipart with the built parts", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-message"),
        {
            input: {
                chatGuid: "c",
                text: "Hey @Alice",
                mentions: [{ start: 4, length: 6, address: "+15550001111" }],
                tempGuid: "t-1"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-multipart");
    const data = transport.requests[0]!.data as Record<string, unknown>;
    assert.equal(data.chatGuid, "c");
    assert.equal(data.tempGuid, "t-1");
    assert.equal(Object.hasOwn(data, "selectedMessageGuid"), false);
    assert.equal(Object.hasOwn(data, "partIndex"), false);
    assert.deepEqual(data.parts, [
        { partIndex: 0, text: "Hey " },
        { partIndex: 0, text: "@Alice", mention: "+15550001111" }
    ]);
});

test("send-message WITH mentions preserves the threaded reply message and part", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-message"),
        {
            input: {
                chatGuid: "c",
                text: "Thanks @Alice",
                mentions: [{ start: 7, length: 6, address: "+15550001111" }],
                selectedMessageGuid: "reply-target",
                partIndex: 3,
                tempGuid: "t-reply"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(transport.requests[0]!.action, "send-multipart");
    const data = transport.requests[0]!.data as Record<string, unknown>;
    assert.equal(data.selectedMessageGuid, "reply-target");
    assert.equal(data.partIndex, 3);
});

test("send-message WITHOUT mentions (or an empty array) stays on the plain send-message path", async () => {
    const { transport, by } = setup();
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi", mentions: [] }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-message", "send-message"]
    );
});

// --- send-contact: server-built vCard shipped through the send-attachment pipeline ---

/** The attachment name the transport received for a `send-attachment` request. */
function sentAttachmentName(transport: FakeTransport): string {
    const req = transport.requests.find(r => r.action === "send-attachment")!;
    return (req.data as { attachmentName: string }).attachmentName;
}

test("send-contact builds a vCard and routes it through send-attachment", async () => {
    const { transport, attachmentStager, by } = setup();
    const r = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: "c",
                firstName: "Ada",
                lastName: "Lovelace",
                organization: "Analytical Engine",
                phones: [{ number: "+15551234567", label: "cell" }],
                emails: [{ address: "ada@example.com", label: "work" }]
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    // It reached the SAME helper action the raw attachment send uses.
    assert.equal(transport.requests[0]!.action, "send-attachment");
    // Filename derived + sanitized from the contact name.
    assert.equal(sentAttachmentName(transport), "Ada_Lovelace.vcf");
    // The securely staged bytes contain a real vCard 3.0 and remain available for handoff.
    const vcf = attachmentStager.staged[0]!.data.toString("utf8");
    assert.ok(vcf.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\n"));
    assert.ok(vcf.includes("FN:Ada Lovelace"));
    assert.ok(vcf.includes("ORG:Analytical Engine"));
    assert.ok(vcf.includes("TEL;TYPE=CELL:+15551234567"));
    assert.ok(vcf.includes("EMAIL;TYPE=WORK:ada@example.com"));
    assert.ok(vcf.endsWith("END:VCARD\r\n"));
    assert.equal(attachmentStager.staged[0]!.prepared, true);
    assert.equal(attachmentStager.staged[0]!.preserved, true);
    assert.equal(attachmentStager.staged[0]!.discarded, false);
});

test("send-contact preserves an exact nonzero iMessage reply target", async () => {
    const { transport, by } = setup();
    const response = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: "c",
                firstName: "Ada",
                selectedMessageGuid: "reply-target",
                partIndex: 10_000
            },
            credential: "pw"
        },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    const data = transport.requests[0]!.data as Record<string, unknown>;
    assert.equal(data.selectedMessageGuid, "reply-target");
    assert.equal(data.partIndex, 10_000);
});

test("send-contact rejects an over-bound reply part before dispatch", async () => {
    const { transport, by } = setup();
    const response = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: "c",
                firstName: "Ada",
                selectedMessageGuid: "reply-target",
                partIndex: 10_001
            },
            credential: "pw"
        },
        ctx,
        auth
    );

    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "validation");
    assert.equal(transport.requests.length, 0);
});

test("send-contact rejects half-specified reply targets before dispatch", async t => {
    for (const input of [
        { chatGuid: "c", firstName: "Ada", selectedMessageGuid: "reply-target" },
        { chatGuid: "c", firstName: "Ada", partIndex: 3 }
    ]) {
        await t.test(Object.hasOwn(input, "selectedMessageGuid") ? "missing partIndex" : "missing message guid", async () => {
            const { transport, by } = setup();
            const response = await executeOperation(
                by("send-contact"),
                { input, credential: "pw" },
                ctx,
                auth
            );

            assert.equal(response.status, 400);
            assert.equal(response.error?.type, "validation");
            assert.equal(transport.requests.length, 0);
        });
    }
});

test("send-contact accepts a phone-only contact (name derived from the number)", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-contact"),
        { input: { chatGuid: "c", phones: [{ number: "+15551234567" }] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(sentAttachmentName(transport), "15551234567.vcf");
});

test("send-contact rejects an empty contact (400) — no name, org, phone, or email", async () => {
    const { by } = setup();
    const r = await executeOperation(by("send-contact"), { input: { chatGuid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});

test("send-contact requires auth (401)", async () => {
    const { by } = setup();
    const r = await executeOperation(by("send-contact"), { input: { chatGuid: "c", firstName: "Ada" } }, ctx, auth);
    assert.equal(r.status, 401);
});

test("send-contact fails cleanly (500, requires-PA) when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(
        by("send-contact"),
        { input: { chatGuid: "c", firstName: "Ada" }, credential: "pw" },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["requires the Private API"]);
});

test("legacy JSON attachment staging reports stable capacity and disk-space errors", async t => {
    const run = async (stager: SecureBufferedAttachmentStager) => {
        const sender = new MessageSender(
            new FakeTransport(),
            new AppleScriptFallback(new FakeRunner(), silent),
            silent,
            stager
        );
        const operation = buildActionOperations({ sender, chatReader: fakeChatReader })
            .find(candidate => candidate.name === "send-attachment")!;
        return await executeOperation(
            operation,
            { input: { chatGuid: "c", name: "a.bin", data: "QUJD" }, credential: "pw" },
            ctx,
            auth
        );
    };

    await t.test("object cap", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-json-staging-object-cap-"));
        const gate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1024,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        const release = await gate.tryAcquire(dir);
        assert.ok(release);
        try {
            const response = await run(new SecureBufferedAttachmentStager(dir, gate));
            assert.equal(response.status, 503);
            assert.equal(response.error?.type, "staging_object_limit");
            assert.equal(response.error?.retryable, true);
        } finally {
            await release();
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    await t.test("low disk", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-json-staging-low-disk-"));
        const gate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1024,
            maxStagingObjects: 8,
            minFreeBytes: 100,
            statDiskAvailableBytes: async () => 0
        });
        try {
            const response = await run(new SecureBufferedAttachmentStager(dir, gate));
            assert.equal(response.status, 503);
            assert.equal(response.error?.type, "staging_space_low");
            assert.equal(response.error?.retryable, true);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    await t.test("disk fills during write", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-json-staging-enospc-"));
        const gate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1024,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        const noSpace = Object.assign(new Error("injected disk full"), { code: "ENOSPC" });
        const stager = new SecureBufferedAttachmentStager(
            dir,
            gate,
            async () => {
                throw noSpace;
            }
        );
        try {
            const response = await run(stager);
            assert.equal(response.status, 503);
            assert.equal(response.error?.type, "staging_space_low");
            assert.equal(response.error?.retryable, true);
            assert.equal(gate.reservedBytes, 0, "the failed write releases its reservation");
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    await t.test("request exceeds quota", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-json-staging-too-large-"));
        const gate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 2,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        try {
            const response = await run(new SecureBufferedAttachmentStager(dir, gate));
            assert.equal(response.status, 413);
            assert.equal(response.error?.type, "staging_request_too_large");
            assert.equal(response.error?.retryable, false);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});

test("send-contact dedups a retried tempGuid — the card is sent once", async () => {
    const { transport, by } = setupIdempotent();
    const input = { chatGuid: "c", firstName: "Ada", tempGuid: "ct-1" };
    const r1 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    const r2 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    assert.equal((r1.data as { guid: string }).guid, "GUID-1");
    assert.equal((r2.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not send twice");
});

// --- Feature A: group-icon REMOVE operation (SET is the multipart route in groupIconRoutes.ts) ---

test("remove-group-icon maps to update-group-photo with an EMPTY filePath (removes)", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(by("remove-group-icon"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { removed: boolean }).removed, true);
    assert.equal(transport.requests[0]!.action, "update-group-photo");
    assert.deepEqual(transport.requests[0]!.data, { chatGuid: "c", filePath: "" });
});

test("remove-group-icon requires auth", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("remove-group-icon"), { input: { guid: "c" } }, ctx, auth)).status, 401);
});

// --- Batch 4: mark-unread + delete-chat + delete-message (destructive, Private-API-only) ---

test("mark-chat-unread / delete-chat / delete-message map to the right helper actions", async () => {
    const { transport, by } = setup();
    const u = await executeOperation(
        by("mark-chat-unread"),
        { input: { guid: fakeOneToOneGuid }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(u.status, 200);
    assert.equal((u.data as { unread: boolean }).unread, true);

    const dc = await executeOperation(by("delete-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(dc.status, 200);
    assert.equal((dc.data as { deleted: boolean }).deleted, true);

    const dm = await executeOperation(by("delete-message"), { input: { guid: "m", chatGuid: "c", partIndex: 1 }, credential: "pw" }, ctx, auth);
    assert.equal(dm.status, 200);
    assert.equal((dm.data as { deleted: boolean }).deleted, true);

    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["mark-chat-unread", "delete-chat", "delete-message"]
    );
    // delete-message carries chatGuid + messageGuid (from :guid) + partIndex.
    assert.deepEqual(transport.requests[2]!.data, { chatGuid: "c", messageGuid: "m", partIndex: 1 });
});

test("delete-message requires chatGuid (400); the destructive ops require auth (401)", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("delete-message"), { input: { guid: "m" }, credential: "pw" }, ctx, auth)).status, 400);
    assert.equal((await executeOperation(by("delete-chat"), { input: { guid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("mark-chat-unread"), { input: { guid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("delete-message"), { input: { guid: "m", chatGuid: "c" } }, ctx, auth)).status, 401);
});

test("delete ops fail cleanly (500, requires-PA) when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(by("delete-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assertGenericInternalError(r, ["requires the Private API"]);
});

// --- RCS send-attachment: immediate-ack + async failure reporting (the photo phantom-failure fix) ---

const RCS_GUID = "RCS;-;+15557654321";

/** Build the ops with a controllable fake RcsSender + a captured onRcsSendError. */
function setupRcs(
    sendMedia: () => Promise<unknown>,
    rcsMediaDispatchGate = new RcsMediaDispatchGate(),
    idempotency: IdempotencyCache<SendResult> = new IdempotencyCache<SendResult>()
) {
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const sendErrors: Array<{
        tempGuid: string;
        chatGuid: string;
        code: number;
        retryable?: boolean;
        attemptGuid?: string;
    }> = [];
    const wireTmpIds: string[] = [];
    let sendMediaCalls = 0;
    const dispatch = (...args: unknown[]) => {
        sendMediaCalls += 1;
        void args;
        return sendMedia();
    };
    const rcsSender = {
        captureAdmission: () => ({
            assertReady: (liveReady: boolean) => {
                if (!liveReady) throw new RcsSendError("sender_stopped_not_dispatched", "RCS sender stopped before dispatch");
            }
        }),
        sendMedia: (...args: unknown[]) => dispatch(...args),
        sendPreparedMedia: (input: {
            tmpID?: string;
            prepareDataBase64(assertCurrent: () => void): Promise<string>;
            beforeDispatch?: () => void;
        }) => {
            if (input.tmpID) wireTmpIds.push(input.tmpID);
            let resolvePreparation!: () => void;
            let rejectPreparation!: (error: unknown) => void;
            const preparation = new Promise<void>((resolve, reject) => {
                resolvePreparation = resolve;
                rejectPreparation = reject;
            });
            void preparation.catch(() => undefined);
            const physical = (async () => {
                try {
                    await input.prepareDataBase64(() => undefined);
                    input.beforeDispatch?.();
                    resolvePreparation();
                } catch (error) {
                    rejectPreparation(error);
                    throw error;
                }
                return dispatch();
            })();
            return { preparation, outcome: physical, physical };
        }
    } as unknown as Parameters<typeof buildActionOperations>[0]["rcsSender"];
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        rcsSender,
        rcsEnabled: () => true,
        rcsMediaDispatchGate,
        idempotency,
        onRcsSendError: (tempGuid, chatGuid, code, retryable, attemptGuid) =>
            sendErrors.push({
                tempGuid,
                chatGuid,
                code,
                retryable,
                ...(attemptGuid ? { attemptGuid } : {})
            })
    });
    return {
        by: (n: string) => list.find(o => o.name === n)!,
        sendErrors,
        wireTmpIds,
        calls: () => sendMediaCalls,
        gate: rcsMediaDispatchGate
    };
}

test("send-contact rejects a targeted RCS contact before media dispatch", async () => {
    const h = setupRcs(() => Promise.resolve({ status: "SUCCESS", tmpID: "unexpected", type: "RCS" }));
    const response = await executeOperation(
        h.by("send-contact"),
        {
            input: {
                chatGuid: RCS_GUID,
                firstName: "Ada",
                selectedMessageGuid: "rcs-reply-target",
                partIndex: 4
            },
            credential: "pw"
        },
        ctx,
        auth
    );

    assert.equal(response.status, 400);
    assert.equal(response.error?.type, "validation");
    assert.equal(h.calls(), 0);
    assert.equal(h.gate.active, 0);
});

/** Let queued microtasks/timers flush so a background .catch can run. */
const flush = () => new Promise(r => setTimeout(r, 10));

test("send-attachment (RCS, with tempGuid) acks IMMEDIATELY without awaiting the send", async () => {
    // sendMedia never settles during the request — a real slow photo relay. The op must still return.
    let settle: () => void = () => {};
    const h = setupRcs(() => new Promise<unknown>(res => { settle = () => res({ status: "SUCCESS", tmpID: "temp-1", type: "RCS" }); }));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "temp-1" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 200, "acks 200 even though the send has not settled");
    const ack = res.data as SendResult;
    assert.equal(ack.guid, "temp-1", "acks back the tempGuid immediately");
    const correlation = parseRcsAttemptCorrelation(h.wireTmpIds[0]);
    assert.equal(ack.attemptGuid, correlation?.attemptGuid, "the ack owns the exact admitted attempt");
    assert.equal(Object.hasOwn(ack, "tmpID"), false, "the opaque sidecar correlation stays private");
    assert.equal(h.calls(), 1, "the send was dispatched");
    assert.equal(h.gate.active, 1, "the detached send remains charged while it is pending");
    assert.equal(h.sendErrors.length, 0, "no failure reported yet");
    settle(); // complete the background send as success
    await flush();
    assert.equal(h.gate.active, 0, "settlement releases detached-send capacity");
    assert.equal(h.sendErrors.length, 0, "a successful background send reports NO error");
});

test("send-attachment (RCS, with tempGuid): a background send FAILURE surfaces as message-send-error", async () => {
    const err = new RcsSendError("http_502", "sidecar 502");
    const h = setupRcs(() => new Promise<never>((_resolve, reject) => setTimeout(() => reject(err), 0)));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "temp-2" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 200, "still acks 200 immediately (failure comes async)");
    await flush();
    assert.equal(h.sendErrors.length, 1, "the background failure was reported");
    assert.equal(h.gate.active, 0, "failure releases detached-send capacity");
    assert.equal(h.sendErrors[0]!.tempGuid, "temp-2", "keyed by tempGuid so the app flips the right bubble");
    assert.equal(h.sendErrors[0]!.code, 502, "http_502 → error code 502");
    assert.equal(h.sendErrors[0]!.retryable, false, "an accepted request with an unknown outcome cannot auto-retry");
    const correlation = parseRcsAttemptCorrelation(h.wireTmpIds[0]);
    assert.equal(correlation?.tempGuid, "temp-2");
    assert.equal((res.data as SendResult).attemptGuid, correlation?.attemptGuid);
    assert.equal(h.sendErrors[0]!.attemptGuid, correlation?.attemptGuid);
});

test("legacy JSON RCS sends share a bounded background dispatch gate", async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 8 });
    const settlers: Array<() => void> = [];
    const h = setupRcs(
        () =>
            new Promise<unknown>(resolve => {
                settlers.push(() => resolve({ status: "SUCCESS", tmpID: "done", type: "RCS" }));
            }),
        gate
    );
    const send = (tempGuid: string) =>
        executeOperation(
            h.by("send-attachment"),
            { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid }, credential: "pw" },
            ctx,
            auth
        );

    assert.equal((await send("held-1")).status, 200);
    assert.equal(gate.active, 1);
    assert.equal(gate.reservedEncodedBytes, 4);

    const busy = await send("blocked-2");
    assert.equal(busy.status, 503, "a second detached payload is rejected before dispatch");
    assert.equal(busy.error?.type, "rcs_dispatch_busy");
    assert.equal(busy.error?.retryable, true);
    assert.equal(h.calls(), 1);

    settlers.shift()?.();
    await flush();
    assert.equal(gate.active, 0);
    assert.equal((await send("retry-2")).status, 200, "capacity recovers after settlement");
    assert.equal(h.calls(), 2);
    settlers.shift()?.();
    await flush();
    assert.equal(gate.active, 0);
});

test("legacy JSON RCS sends reject data beyond the shared encoded-byte budget", async () => {
    const h = setupRcs(
        () => Promise.resolve({ status: "SUCCESS", tmpID: "unexpected", type: "RCS" }),
        new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 3 })
    );
    const response = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "too-big" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(response.status, 413);
    assert.equal(response.error?.type, "rcs_dispatch_too_large");
    assert.equal(response.error?.retryable, false);
    assert.equal(h.calls(), 0, "the sidecar is never called when capacity admission fails");
    assert.equal(h.gate.active, 0);
});

test("a synchronous background-sender throw cannot leak legacy RCS capacity", async () => {
    const h = setupRcs(() => {
        throw new Error("synchronous sender failure");
    });
    const response = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "sync-throw" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(response.status, 500);
    assert.equal(h.calls(), 1);
    assert.equal(h.gate.active, 0);
    assert.equal(h.gate.reservedEncodedBytes, 0);
});

test("a pending RCS handoff stays deduplicated beyond the normal success TTL", async () => {
    const pending: Array<{
        resolve: (value: unknown) => void;
        reject: (reason: unknown) => void;
    }> = [];
    const idempotency = new IdempotencyCache<SendResult>({ ttlMs: 50 });
    const h = setupRcs(
        () =>
            new Promise<unknown>((resolve, reject) => {
                pending.push({ resolve, reject });
            }),
        new RcsMediaDispatchGate({ maxConcurrent: 2, maxEncodedBytes: 16 }),
        idempotency
    );
    const send = () =>
        executeOperation(
            h.by("send-attachment"),
            {
                input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "same-generation" },
                credential: "pw"
            },
            ctx,
            auth
        );

    assert.equal((await send()).status, 200);
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal((await send()).status, 200);
    assert.equal(h.calls(), 1, "an unresolved detached send must not age out and dispatch again");

    pending[0]!.resolve({ status: "SUCCESS", tmpID: "same-generation", type: "RCS" });
    await flush();
    assert.equal((await send()).status, 200);
    assert.equal(h.calls(), 1, "the confirmed handoff remains replayable for its success TTL");
    assert.equal(h.gate.active, 0);
});

test("send-attachment (RCS, NO tempGuid): stays synchronous so a failure still 500s", async () => {
    const h = setupRcs(() => Promise.reject(new RcsSendError("FAILURE_2", "google rejected")));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 500, "without a tempGuid the send stays synchronous and the failure 500s");
    assert.equal(h.sendErrors.length, 0, "no async message-send-error on the synchronous path");
    assert.equal(h.gate.active, 0, "synchronous failure releases dispatch capacity");
});

// ── Idempotency: a retried send (same tempGuid) must not send twice (#190/#673) ──────
function setupIdempotent() {
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const idempotency = new IdempotencyCache<SendResult>();
    const list = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    return { transport, by: (n: string) => list.find(o => o.name === n)! };
}

test("send-message dedups a retried tempGuid — the transport sends once, same ack both times", async () => {
    const { transport, by } = setupIdempotent();
    const input = { chatGuid: "c", text: "hi", tempGuid: "t-1" };
    const r1 = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const r2 = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    assert.equal((r1.data as { guid: string }).guid, "GUID-1");
    assert.equal((r2.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not send twice");
});

test("new-chat dedups a retried tempGuid — chat creation and its initial message run once", async () => {
    const { transport, by } = setupIdempotent();
    transport.response = { data: { chatGuid: "iMessage;-;+15551234567" } };
    const input = {
        addresses: ["+15551234567"],
        message: "hello",
        service: "iMessage",
        tempGuid: "new-chat-once"
    };

    const first = await executeOperation(by("new-chat"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("new-chat"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, first.data);
    assert.equal(transport.requests.length, 1, "the helper must create/send only once");
    assert.equal(transport.requests[0]!.action, "create-chat");
    assert.equal((transport.requests[0]!.data as { tempGuid?: string }).tempGuid, "new-chat-once");
});

test("one-to-one iMessage new-chat requires explicit service, bounded input, and retry ownership", async () => {
    const { transport, by } = setupIdempotent();
    for (const invalid of [
        { addresses: ["+15551234567"], message: "hello", tempGuid: "missing-service" },
        { addresses: ["+15551234567"], service: "iMessage", message: "hello" },
        { addresses: ["+15551234567", "+15557654321"], service: "iMessage", message: "hello", tempGuid: "group" },
        { addresses: ["5551234567"], service: "iMessage", message: "hello", tempGuid: "local" },
        { addresses: ["+15551234567"], service: "SMS", message: "hello", tempGuid: "sms" },
        { addresses: ["+15551234567"], service: "iMessage", message: "  ", tempGuid: "blank" }
    ]) {
        const response = await executeOperation(by("new-chat"), { input: invalid, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 400);
    }
    assert.equal(transport.requests.length, 0, "invalid inputs never dispatch");
});

test("default-off iMessage new-chat returns retryable 503 without dispatch", async () => {
    const transport = new FakeTransport();
    transport.connected = false;
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const idempotency = new IdempotencyCache<SendResult>();
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    const newChat = operations.find(operation => operation.name === "new-chat")!;
    const input = { addresses: ["+15551234567"], service: "iMessage", message: "hello", tempGuid: "offline" };
    const response = await executeOperation(newChat, { input, credential: "pw" }, ctx, auth);
    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "imessage_new_chat_unavailable");
    assert.equal(response.error?.retryable, true);
    assert.equal(transport.requests.length, 0);
});

test("iMessage new-chat refuses a missing durable retry ledger before dispatch", async () => {
    const { transport, by } = setup();
    const response = await executeOperation(by("new-chat"), {
        input: { addresses: ["+15551234567"], service: "iMessage", message: "hello", tempGuid: "no-ledger" },
        credential: "pw"
    }, ctx, auth);
    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "idempotency_persistence_unavailable");
    assert.equal(transport.requests.length, 0);
});

test("new-chat rejects reuse of a tempGuid for a different request fingerprint", async () => {
    const { transport, by } = setupIdempotent();
    transport.response = { data: { chatGuid: "iMessage;-;+15551234567" } };
    const first = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: ["+15551234567"],
                message: "first recipient",
                service: "iMessage",
                tempGuid: "new-chat-conflict"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    const conflict = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: ["+15557654321"],
                message: "different recipient",
                service: "iMessage",
                tempGuid: "new-chat-conflict"
            },
            credential: "pw"
        },
        ctx,
        auth
    );

    assert.equal(first.status, 200);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.error?.type, "idempotency_key_reused");
    assert.equal(conflict.error?.retryable, false);
    assert.equal(transport.requests.length, 1, "a conflicting reuse must never reach the helper");
});

test("ambiguous helper outcomes are retained for every idempotent iMessage operation", async t => {
    const cases: Array<{ name: string; operation: string; input: Record<string, unknown>; action: string }> = [
        {
            name: "plain text",
            operation: "send-message",
            input: { chatGuid: "c", text: "hi", tempGuid: "unknown-text" },
            action: "send-message"
        },
        {
            name: "new iMessage chat",
            operation: "new-chat",
            input: {
                addresses: ["+15551234567"],
                service: "iMessage",
                message: "hi",
                tempGuid: "unknown-new-chat"
            },
            action: "create-chat"
        },
        {
            name: "mention text",
            operation: "send-message",
            input: {
                chatGuid: "c",
                text: "@A",
                mentions: [{ start: 0, length: 2, address: "+15551234567" }],
                tempGuid: "unknown-mention"
            },
            action: "send-multipart"
        },
        {
            name: "attachment",
            operation: "send-attachment",
            input: { chatGuid: "c", name: "a.bin", data: "QQ==", tempGuid: "unknown-attachment" },
            action: "send-attachment"
        },
        {
            name: "contact",
            operation: "send-contact",
            input: { chatGuid: "c", firstName: "Ada", tempGuid: "unknown-contact" },
            action: "send-attachment"
        }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async () => {
            const transport = new UnknownOutcomeTransport();
            const sender = new MessageSender(
                transport,
                new AppleScriptFallback(new FakeRunner(), silent),
                silent,
                new FakeAttachmentStager()
            );
            const operations = buildActionOperations({
                sender,
                chatReader: fakeChatReader,
                idempotency: new IdempotencyCache<SendResult>()
            });
            const operation = operations.find(candidate => candidate.name === fixture.operation)!;

            const first = await executeOperation(operation, { input: fixture.input, credential: "pw" }, ctx, auth);
            const second = await executeOperation(operation, { input: fixture.input, credential: "pw" }, ctx, auth);

            assert.equal(first.status, 500);
            assert.equal(second.status, 500);
            assert.equal(first.error?.type, "idempotency_outcome_unknown");
            assert.equal(first.error?.retryable, false);
            assert.equal(second.error?.type, "idempotency_outcome_unknown");
            assert.equal(second.error?.retryable, false);
            assert.equal(transport.requests.length, 1, "the retry replays the retained failure");
            assert.equal(transport.requests[0]!.action, fixture.action);
        });
    }
});

test("an ambiguous iMessage send is not dispatched again after a daemon-style cache reopen", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-action-idempotency-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    const transport = new UnknownOutcomeTransport();
    const input = { chatGuid: "c", text: "hi", tempGuid: "restart-unknown" };
    try {
        const firstCache = new IdempotencyCache<SendResult>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<SendResult>(dbPath)
        });
        const firstOps = buildActionOperations({
            sender: new MessageSender(
                transport,
                new AppleScriptFallback(new FakeRunner(), silent),
                silent,
                new FakeAttachmentStager()
            ),
            chatReader: fakeChatReader,
            idempotency: firstCache
        });
        const first = await executeOperation(
            firstOps.find(candidate => candidate.name === "send-message")!,
            { input, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(first.status, 500);
        assert.equal(transport.requests.length, 1);
        firstCache.close();

        const reopenedCache = new IdempotencyCache<SendResult>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<SendResult>(dbPath)
        });
        const reopenedOps = buildActionOperations({
            sender: new MessageSender(
                transport,
                new AppleScriptFallback(new FakeRunner(), silent),
                silent,
                new FakeAttachmentStager()
            ),
            chatReader: fakeChatReader,
            idempotency: reopenedCache
        });
        const replay = await executeOperation(
            reopenedOps.find(candidate => candidate.name === "send-message")!,
            { input, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(replay.status, 500);
        assert.equal(replay.error?.type, "idempotency_outcome_unknown");
        assert.equal(replay.error?.retryable, false);
        assert.equal(transport.requests.length, 1, "reopen replays the tombstone without another helper frame");
        reopenedCache.close();
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("send-message WITHOUT a tempGuid is never deduped (sends each time)", async () => {
    const { transport, by } = setupIdempotent();
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "a" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "a" }, credential: "pw" }, ctx, auth);
    assert.equal(transport.requests.length, 2);
});

test("send operations map idempotency key and capacity limits before dispatch", async () => {
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const idempotency = new IdempotencyCache<SendResult>({ maxEntries: 1, maxKeyBytes: 8 });
    await idempotency.run(
        "occupied",
        "occupied-request-fingerprint",
        async () => ({ guid: "existing", viaPrivateApi: true })
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    const operation = operations.find(o => o.name === "send-message")!;

    const full = await executeOperation(
        operation,
        { input: { chatGuid: "c", text: "hi", tempGuid: "new-key" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(full.status, 503);
    assert.equal(full.error?.type, "idempotency_capacity_exhausted");
    assert.equal(full.error?.retryable, true);

    const invalid = await executeOperation(
        operation,
        { input: { chatGuid: "c", text: "hi", tempGuid: "too-long-key" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "idempotency_key_invalid");
    assert.equal(invalid.error?.retryable, false);
    assert.equal(transport.requests.length, 0, "neither rejected key reaches the message transport");
});

test("two CONCURRENT retries of the same tempGuid collapse to a single send", async () => {
    const transport = new FakeTransport();
    let release!: (v: TransportResponse) => void;
    transport.send = async (req: TransportRequest): Promise<TransportResponse> => {
        transport.requests.push(req);
        return new Promise<TransportResponse>(res => {
            release = res;
        });
    };
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const list = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency: new IdempotencyCache<SendResult>() });
    const op = list.find(o => o.name === "send-message")!;
    const input = { chatGuid: "c", text: "hi", tempGuid: "t-9" };
    const p1 = executeOperation(op, { input, credential: "pw" }, ctx, auth);
    const p2 = executeOperation(op, { input, credential: "pw" }, ctx, auth);
    await new Promise(r => setTimeout(r, 10)); // let both requests reach the cache
    release({ identifier: "GUID-9" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal((r1.data as { guid: string }).guid, "GUID-9");
    assert.equal((r2.data as { guid: string }).guid, "GUID-9");
    assert.equal(transport.requests.length, 1, "only one send should reach the transport");
});

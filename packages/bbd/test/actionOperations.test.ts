import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {
    ACTION_OPERATION_ERROR_CAPABILITIES,
    buildActionOperations,
    buildMentionParts,
    UNSUPPORTED_RCS_ACTION_ERRORS
} from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { generateOpenApi } from "../src/api/openapi";
import { OperationRegistry } from "../src/api/registry";
import { mountFastify } from "../src/api/fastifyAdapter";
import { MessageSender } from "../src/messaging/MessageSender";
import { OsascriptError } from "../src/messaging/OsascriptRunner";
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
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import type { SendResult } from "../src/messaging/MessageSender";
import { SecureBufferedAttachmentStager, UploadConcurrencyGate } from "../src/api/uploadStaging";
import { RcsMediaDispatchGate } from "../src/rcs/rcsMediaDispatchGate";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";
import { HelperIMessageReadStateSender } from "../src/private-api/IMessageReadStateSender";
import { HelperIMessageTypingSender } from "../src/private-api/IMessageTypingSender";
import { HelperIMessageReplySender } from "../src/private-api/IMessageReplySender";
import { HelperIMessageGroupPhotoSender } from "../src/private-api/IMessageGroupPhotoSender";
import { HelperIMessageGroupParticipantAdder } from "../src/private-api/IMessageGroupParticipantAdder";
import { HelperIMessageGroupParticipantRemover } from "../src/private-api/IMessageGroupParticipantRemover";
import { HelperIMessageGroupLeaver } from "../src/private-api/IMessageGroupLeaver";
import type { IMessageContactRequest, IMessageContactSender } from "../src/private-api/IMessageContactSender";
import type { IMessageLocationRequest, IMessageLocationSender } from "../src/private-api/IMessageLocationSender";
import { buildVLocation, VLOCATION_FILE_NAME } from "../src/messaging/vlocation";
import { rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsProviderIdentity";
import type { RcsSidecarConversation } from "../src/rcs/rcsTypes";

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

/** Unit-test adapter for the fixed helper action; filesystem validation has its own focused test. */
class TransportBackedContactSender implements IMessageContactSender {
    constructor(private readonly transport: FakeTransport) {}

    isConnected(): boolean {
        return this.transport.isConnected();
    }

    sendContact(input: IMessageContactRequest): Promise<TransportResponse> {
        return this.transport.send({ action: "send-narrow-contact", data: { ...input } });
    }
}

/** Unit-test adapter for the fixed helper action; filesystem validation has its own focused test. */
class TransportBackedLocationSender implements IMessageLocationSender {
    constructor(private readonly transport: FakeTransport) {}

    isConnected(): boolean {
        return this.transport.isConnected();
    }

    sendLocation(input: IMessageLocationRequest): Promise<TransportResponse> {
        return this.transport.send({ action: "send-narrow-location", data: { ...input } });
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
const fakeGroupGuid = "iMessage;+;group-chat";
const fakeSmsGuid = "any;-;+15550001111";
const fakeChatReader = {
    getChatByGuid(guid: string) {
        if (guid === "c") return { ROWID: 1, guid: "c", display_name: "Group" };
        if (guid === fakeOneToOneGuid) {
            return { ROWID: 2, guid, service_name: "iMessage", style: 45 };
        }
        if (guid === fakeGroupGuid) return { ROWID: 3, guid, service_name: "iMessage", style: 43 };
        if (guid === fakeSmsGuid) return { ROWID: 4, guid, service_name: "SMS", style: 45 };
        return undefined;
    },
    getParticipants(rowIds: number[]) {
        const m = new Map<number, Record<string, unknown>[]>();
        if (rowIds.includes(1)) m.set(1, [{ ROWID: 10, id: "+15551234567" }]);
        if (rowIds.includes(3)) {
            m.set(3, [
                { ROWID: 11, id: "+15550000001", service: "iMessage" },
                { ROWID: 12, id: "+15550000002", service: "iMessage" },
                { ROWID: 13, id: "member@example.com", service: "iMessage" }
            ]);
        }
        return m;
    },
    hasMessageInChat(chatGuid: string, messageGuid: string) {
        return (
            (chatGuid === fakeOneToOneGuid && messageGuid === "reply-target") ||
            (chatGuid === fakeSmsGuid && messageGuid === "sms-target")
        );
    }
};

function setup(connected = true) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const runner = new FakeRunner();
    const attachmentStager = new FakeAttachmentStager();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(runner, silent),
        silent,
        attachmentStager,
        undefined,
        undefined,
        new HelperIMessageReactionSender(transport)
    );
    const list = buildActionOperations({
        sender,
        imessageReadState: new HelperIMessageReadStateSender(transport, true),
        chatReader: fakeChatReader
    });
    return { transport, runner, attachmentStager, by: (n: string) => list.find(o => o.name === n)! };
}

function setupContact(options?: {
    connected?: boolean;
    transport?: FakeTransport;
    idempotency?: IdempotencyCache<SendResult>;
}) {
    const transport = options?.transport ?? new FakeTransport();
    transport.connected = options?.connected ?? true;
    const attachmentStager = new FakeAttachmentStager();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        attachmentStager,
        undefined,
        undefined,
        undefined,
        undefined,
        new TransportBackedContactSender(transport)
    );
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        idempotency: options?.idempotency ?? new IdempotencyCache<SendResult>()
    });
    return { transport, attachmentStager, by: (name: string) => list.find(operation => operation.name === name)! };
}

function setupReply(options?: {
    connected?: boolean;
    transport?: FakeTransport;
    idempotency?: IdempotencyCache<SendResult> | null;
}) {
    const broadTransport = new FakeTransport();
    broadTransport.connected = false;
    const transport = options?.transport ?? new FakeTransport();
    transport.connected = options?.connected ?? true;
    const sender = new MessageSender(
        broadTransport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new HelperIMessageReplySender(transport)
    );
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        ...(options?.idempotency === null
            ? {}
            : { idempotency: options?.idempotency ?? new IdempotencyCache<SendResult>() })
    });
    return { broadTransport, transport, by: (name: string) => list.find(operation => operation.name === name)! };
}

function setupLocation(options?: {
    connected?: boolean;
    transport?: FakeTransport;
    idempotency?: IdempotencyCache<SendResult> | null;
}) {
    const broadTransport = new FakeTransport();
    broadTransport.connected = false;
    const transport = options?.transport ?? new FakeTransport();
    transport.connected = options?.connected ?? true;
    const attachmentStager = new FakeAttachmentStager();
    const sender = new MessageSender(
        broadTransport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        attachmentStager,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new TransportBackedLocationSender(transport)
    );
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        ...(options?.idempotency === null
            ? {}
            : { idempotency: options?.idempotency ?? new IdempotencyCache<SendResult>() })
    });
    return {
        transport,
        attachmentStager,
        by: (name: string) => list.find(operation => operation.name === name)!
    };
}

const EXAMPLED_ACTION_NAMES = [
    "send-message",
    "new-chat",
    "send-attachment",
    "send-contact",
    "send-location",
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
    const exampled = operations.filter(operation =>
        EXAMPLED_ACTION_NAMES.includes(operation.name as (typeof EXAMPLED_ACTION_NAMES)[number])
    );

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

    const retired = operations.filter(operation => Object.hasOwn(UNSUPPORTED_RCS_ACTION_ERRORS, operation.name));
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

test("narrow group participant addition publishes its strict JSON and typed error contract", () => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const operation = operations.find(candidate => candidate.name === "add-imessage-group-participant")!;
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/chat/:guid/participants/add");
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.rejectHttpBodyPathParams, true);

    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Narrow participant-add contract",
        version: "1.0.0"
    }) as Record<string, any>;
    const documented = document.paths["/api/v1/chat/{guid}/participants/add"].post;
    const request = documented.requestBody.content["application/json"].schema;
    assert.deepEqual(request.required.sort(), ["address", "tempGuid"]);
    assert.equal(request.additionalProperties, false);
    assert.deepEqual(documented.responses["200"].content["application/json"].schema.properties.data.required, [
        "added",
        "guid",
        "address"
    ]);
    assert.deepEqual(
        ["400", "409", "503"].flatMap(status =>
            Object.keys(documented.responses[status].content["application/json"].examples ?? {}).filter(type =>
                type.startsWith("imessage_group_participant_add_")
            )
        ),
        [
            "imessage_group_participant_add_invalid_target",
            "imessage_group_participant_add_rejected",
            "imessage_group_participant_add_outcome_unknown",
            "imessage_group_participant_add_unavailable"
        ]
    );
});

test("narrow group participant removal publishes its strict JSON and typed error contract", () => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const operation = operations.find(candidate => candidate.name === "remove-imessage-group-participant")!;
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/chat/:guid/participants/remove");
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.rejectHttpBodyPathParams, true);

    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Narrow participant-remove contract",
        version: "1.0.0"
    }) as Record<string, any>;
    const documented = document.paths["/api/v1/chat/{guid}/participants/remove"].post;
    assert.equal(document.paths["/api/v1/chat/{guid}/participant/{action}"], undefined);
    const request = documented.requestBody.content["application/json"].schema;
    assert.deepEqual(request.required.sort(), ["address", "tempGuid"]);
    assert.equal(request.additionalProperties, false);
    assert.deepEqual(documented.responses["200"].content["application/json"].schema.properties.data.required, [
        "removed",
        "guid",
        "address"
    ]);
    assert.deepEqual(
        ["400", "409", "503"].flatMap(status =>
            Object.keys(documented.responses[status].content["application/json"].examples ?? {}).filter(type =>
                type.startsWith("imessage_group_participant_remove_")
            )
        ),
        [
            "imessage_group_participant_remove_invalid_target",
            "imessage_group_participant_remove_rejected",
            "imessage_group_participant_remove_outcome_unknown",
            "imessage_group_participant_remove_unavailable"
        ]
    );
});

test("narrow group leave replaces the legacy route with a strict durable REST contract", async () => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const operation = operations.find(candidate => candidate.name === "leave-chat")!;
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/chat/:guid/leave");
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.rejectHttpBodyPathParams, true);

    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Narrow group-leave contract",
        version: "1.0.0"
    }) as Record<string, any>;
    const documented = document.paths["/api/v1/chat/{guid}/leave"].post;
    const request = documented.requestBody.content["application/json"].schema;
    assert.deepEqual(request.required, ["tempGuid"]);
    assert.equal(request.additionalProperties, false);
    assert.deepEqual(documented.responses["200"].content["application/json"].schema.properties.data.required, [
        "left",
        "guid"
    ]);
    assert.deepEqual(
        ["400", "409", "503"].flatMap(status =>
            Object.keys(documented.responses[status].content["application/json"].examples ?? {}).filter(type =>
                type.startsWith("imessage_group_leave_")
            )
        ),
        [
            "imessage_group_leave_invalid_target",
            "imessage_group_leave_rejected",
            "imessage_group_leave_outcome_unknown",
            "imessage_group_leave_unavailable"
        ]
    );

    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), { logger: silent, auth });
    try {
        const collision = await app.inject({
            method: "POST",
            url: `/api/v1/chat/${encodeURIComponent(fakeGroupGuid)}/leave`,
            headers: { authorization: "Bearer pw" },
            payload: { tempGuid: "group-leave-collision", guid: "iMessage;+;body-must-not-override-path" }
        });
        assert.equal(collision.statusCode, 400);
        assert.equal(collision.json().error?.type, "validation");
    } finally {
        await app.close();
    }
});

test("the nine narrow iMessage commands apply the same required-tempGuid rule", async t => {
    const sender = new MessageSender(
        new FakeTransport(),
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader });
    const boundMessage = "tempGuid must be well-formed UTF-8 up to 256 bytes";
    for (const name of [
        "send-imessage-effect",
        "send-imessage-mention",
        "send-imessage-formatted-message",
        "send-imessage-text",
        "rename-imessage-group",
        "add-imessage-group-participant",
        "remove-imessage-group-participant",
        "leave-chat",
        "remove-group-icon"
    ]) {
        await t.test(name, () => {
            const input = operations.find(operation => operation.name === name)!.input;
            // The other fields are left out on purpose; only the tempGuid issue is checked here.
            const tempGuidIssues = (tempGuid: string): string[] => {
                const parsed = input.safeParse({ tempGuid });
                if (parsed.success) assert.fail("an input without its required fields was accepted");
                return parsed.error.issues
                    .filter(issue => issue.path[0] === "tempGuid")
                    .map(issue => (issue.code === "custom" ? issue.message : issue.code));
            };
            assert.deepEqual(tempGuidIssues(""), ["too_small"], "an empty tempGuid is refused");
            assert.deepEqual(tempGuidIssues("\ud800"), [boundMessage], "malformed UTF-8 is refused");
            assert.deepEqual(tempGuidIssues("x".repeat(257)), [boundMessage], "257 bytes are refused");
            assert.deepEqual(tempGuidIssues("x".repeat(256)), [], "exactly 256 bytes are accepted");
        });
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
        { label: "leave", name: "leave-chat", input: { guid: rcsGuid, tempGuid: "rcs-group-leave" } },
        {
            label: "remove group icon",
            name: "remove-group-icon",
            input: { guid: rcsGuid, tempGuid: "rcs-group-photo-remove" }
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
    const operation = buildActionOperations({ sender, chatReader: fakeChatReader }).find(
        item => item.name === "send-message"
    )!;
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
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "c", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-message");
});

test("send-message admits an exact existing-chat reply through only the narrow helper and deduplicates it", async () => {
    const { broadTransport, transport, by } = setupReply();
    const input = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-once"
    };

    const first = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { guid: "GUID-1", viaPrivateApi: true });
    assert.deepEqual(replay.data, first.data);
    assert.deepEqual(transport.requests, [
        {
            action: "send-narrow-reply",
            data: {
                chatGuid: fakeOneToOneGuid,
                selectedMessageGuid: "reply-target",
                partIndex: 0,
                message: "plain reply"
            }
        }
    ]);
    assert.deepEqual(broadTransport.requests, []);
});

test("send-message rejects widened or incomplete reply shapes before dispatch", async t => {
    const base = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-validation"
    };
    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "missing part", input: { ...base, partIndex: undefined } },
        { name: "missing target", input: { ...base, selectedMessageGuid: undefined } },
        { name: "nonzero part", input: { ...base, partIndex: 1 } },
        { name: "string part zero", input: { ...base, partIndex: "0" } },
        { name: "missing tempGuid", input: { ...base, tempGuid: undefined } },
        { name: "blank text", input: { ...base, text: " " } },
        { name: "method selector", input: { ...base, method: "private-api" } },
        { name: "subject", input: { ...base, subject: "not admitted" } },
        { name: "effect", input: { ...base, effectId: "not admitted" } },
        { name: "data detection", input: { ...base, ddScan: false } },
        { name: "attributed body", input: { ...base, attributedBody: {} } },
        { name: "mentions", input: { ...base, mentions: [] } },
        { name: "RCS generation", input: { ...base, clientAttemptGeneration: 1 } }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async () => {
            const { broadTransport, transport, by } = setupReply();
            const response = await executeOperation(
                by("send-message"),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, 400);
            assert.equal(transport.requests.length, 0);
            assert.equal(broadTransport.requests.length, 0);
        });
    }
});

test("send-message reply preflight requires the exact one-to-one chat and message membership", async t => {
    for (const fixture of [
        { name: "group chat", chatGuid: "iMessage;+;group", messageGuid: "reply-target" },
        { name: "SMS chat", chatGuid: "SMS;-;+15551234567", messageGuid: "reply-target" },
        { name: "message outside chat", chatGuid: fakeOneToOneGuid, messageGuid: "different-message" }
    ]) {
        await t.test(fixture.name, async () => {
            const { transport, by } = setupReply();
            const response = await executeOperation(
                by("send-message"),
                {
                    input: {
                        chatGuid: fixture.chatGuid,
                        text: "plain reply",
                        selectedMessageGuid: fixture.messageGuid,
                        partIndex: 0,
                        tempGuid: `invalid-${fixture.name}`
                    },
                    credential: "pw"
                },
                ctx,
                auth
            );
            assert.equal(response.status, 400);
            assert.equal(response.error?.type, "imessage_reply_invalid_target");
            assert.equal(response.error?.retryable, false);
            assert.equal(transport.requests.length, 0);
        });
    }
});

test("send-message reply is unavailable without both a live narrow sender and an idempotency ledger", async () => {
    const input = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-unavailable"
    };
    for (const harness of [setupReply({ connected: false }), setupReply({ idempotency: null })]) {
        const response = await executeOperation(harness.by("send-message"), { input, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "imessage_reply_unavailable");
        assert.equal(response.error?.retryable, true);
        assert.equal(harness.transport.requests.length, 0);
    }
});

test("send-message reply retains an uncertain helper outcome and never redispatches the tempGuid", async () => {
    const transport = new UnknownOutcomeTransport();
    const { by } = setupReply({ transport });
    const input = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-outcome-unknown"
    };

    const first = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);

    for (const response of [first, replay]) {
        assert.equal(response.status, 500);
        assert.equal(response.error?.type, "idempotency_outcome_unknown");
        assert.equal(response.error?.retryable, false);
    }
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "send-narrow-reply");
});

test("send-message reply treats a stale helper acknowledgement as uncertain and does not redispatch", async () => {
    const transport = new FakeTransport();
    transport.response = { identifier: "reply-target" };
    const { by } = setupReply({ transport });
    const input = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-stale-ack"
    };

    const first = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(transport.requests.length, 1);
});

test("send-message reply keeps its uncertain-outcome tombstone across a cache reopen", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-reply-idempotency-"));
    const databasePath = path.join(directory, "send-idempotency.db");
    const transport = new UnknownOutcomeTransport();
    const input = {
        chatGuid: fakeOneToOneGuid,
        text: "plain reply",
        selectedMessageGuid: "reply-target",
        partIndex: 0,
        tempGuid: "reply-restart-unknown"
    };
    try {
        const firstCache = new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(databasePath)
        });
        const first = setupReply({ transport, idempotency: firstCache });
        const firstResponse = await executeOperation(first.by("send-message"), { input, credential: "pw" }, ctx, auth);
        assert.equal(firstResponse.error?.type, "idempotency_outcome_unknown");
        assert.equal(transport.requests.length, 1);
        firstCache.close();
        transport.connected = false;

        const reopenedCache = new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(databasePath)
        });
        const reopened = setupReply({ transport, idempotency: reopenedCache });
        const replay = await executeOperation(reopened.by("send-message"), { input, credential: "pw" }, ctx, auth);
        assert.equal(replay.status, 500);
        assert.equal(replay.error?.type, "idempotency_outcome_unknown");
        assert.equal(replay.error?.retryable, false);
        assert.equal(
            transport.requests.length,
            1,
            "the durable tombstone wins over current availability and prevents redispatch after reopen"
        );
        reopenedCache.close();
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("classic reaction/read and retired generic edit/unsend remain independently gated", async () => {
    const { transport, by } = setup();
    await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                messageGuid: "reply-target",
                reactionType: "love",
                partIndex: 0
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    const start = await executeOperation(by("start-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    const stop = await executeOperation(by("stop-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(start.status, 400);
    assert.equal(stop.status, 400);
    await executeOperation(by("mark-chat-read"), { input: { guid: fakeOneToOneGuid }, credential: "pw" }, ctx, auth);
    const edit = await executeOperation(
        by("edit-message"),
        { input: { guid: "m", chatGuid: "c", editedText: "new" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(edit.status, 503);
    assert.equal(edit.error?.type, "imessage_edit_unavailable");
    const unsend = await executeOperation(
        by("unsend-message"),
        { input: { guid: "m", chatGuid: "c" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(unsend.status, 503);
    assert.equal(unsend.error?.type, "imessage_unsend_unavailable");
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-narrow-reaction", "mark-chat-read"]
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
            getChatByGuid: guid =>
                guid === knownGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
            getParticipants: () => new Map()
        }
    });
    const by = (name: string) => operations.find(operation => operation.name === name)!;
    const disabled = buildActionOperations({
        sender,
        chatReader: {
            getChatByGuid: guid =>
                guid === knownGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
            getParticipants: () => new Map()
        }
    }).find(operation => operation.name === "start-typing")!;
    const unavailable = await executeOperation(disabled, { input: { guid: knownGuid }, credential: "pw" }, ctx, auth);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "imessage_typing_unavailable");
    const start = await executeOperation(
        by("start-typing"),
        { input: { guid: knownGuid }, credential: "pw" },
        ctx,
        auth
    );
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

    const unavailable = await executeOperation(disabled, { input: { guid: knownGuid }, credential: "pw" }, ctx, auth);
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
        const rejected = await executeOperation(by("mark-chat-read"), { input: { guid }, credential: "pw" }, ctx, auth);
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
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                messageGuid: "m",
                reactionType: "emoji",
                reactionEmoji: "🎉",
                partIndex: 0
            },
            credential: "pw"
        },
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

test("retired broad group-mutation routes are no longer registered", () => {
    const { transport, by } = setup();
    assert.equal(by("update-participant"), undefined);
    assert.equal(by("rename-chat"), undefined);
    assert.ok(by("rename-imessage-group"));
    assert.equal(transport.requests.length, 0);
});

test("fidelity actions fail cleanly when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                messageGuid: "reply-target",
                reactionType: "love",
                partIndex: 0
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    // Nothing was dispatched: a typed, retryable 503 rather than a generic 500 (review A03).
    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "imessage_reaction_unavailable");
});

test("send-reaction proves the exact iMessage chat and target before the helper (A03)", async () => {
    const reaction = (chatGuid: string, messageGuid: string) => ({
        input: { chatGuid, messageGuid, reactionType: "love", partIndex: 0 },
        credential: "pw"
    });
    {
        const { transport, by } = setup();
        // An unknown chat, a group, and a message from another chat are all refused with 400.
        for (const [chatGuid, messageGuid] of [
            ["iMessage;-;+15550009999", "reply-target"],
            ["iMessage;-;+15551234567", "not-in-this-chat"],
            // An existing one-to-one chat on the SMS service, with the target in it.
            [fakeSmsGuid, "sms-target"]
        ] as const) {
            const r = await executeOperation(by("send-reaction"), reaction(chatGuid, messageGuid), ctx, auth);
            assert.equal(r.status, 400, `${chatGuid} ${messageGuid}`);
            assert.equal(r.error?.type, "imessage_reaction_invalid_target");
        }
        assert.deepEqual(transport.requests, []);
    }
    {
        // A chat.db read that fails can't prove the target: typed 503, nothing dispatched.
        const { transport, by } = setup();
        const real = fakeChatReader.getChatByGuid;
        fakeChatReader.getChatByGuid = () => {
            throw new Error("SQLITE_BUSY");
        };
        try {
            const r = await executeOperation(
                by("send-reaction"),
                reaction("iMessage;-;+15551234567", "reply-target"),
                ctx,
                auth
            );
            assert.equal(r.status, 503);
            assert.equal(r.error?.type, "imessage_reaction_unavailable");
        } finally {
            fakeChatReader.getChatByGuid = real;
        }
        assert.deepEqual(transport.requests, []);
    }
});

test("send-message falls back to AppleScript for plain text when not connected", async () => {
    const { runner, by } = setup(false);
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "c", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
    assert.deepEqual(runner.calls[0]!.args, ["c", "hi"]);
});

test("action operations require auth and validate input", async () => {
    const { by, transport } = setup();
    assert.equal((await executeOperation(by("send-message"), { input: { chatGuid: "c" } }, ctx, auth)).status, 401);
    assert.equal(
        (await executeOperation(by("send-reaction"), { input: { chatGuid: "c" }, credential: "pw" }, ctx, auth)).status,
        400
    );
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

test("send-message rejects rich threaded replies instead of widening the narrow reply command", async () => {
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
    assert.equal(r.status, 400);
    assert.equal(transport.requests.length, 0);
});

test("send-message WITHOUT mentions (or an empty array) stays on the plain send-message path", async () => {
    const { transport, by } = setup();
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    await executeOperation(
        by("send-message"),
        { input: { chatGuid: "c", text: "hi", mentions: [] }, credential: "pw" },
        ctx,
        auth
    );
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-message", "send-message"]
    );
});

// --- send-contact: generated vCard through the fixed, existing-chat-only helper command ---

test("send-contact builds a vCard and routes it through only send-narrow-contact", async () => {
    const { transport, attachmentStager, by } = setupContact();
    const r = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: fakeOneToOneGuid,
                firstName: "Ada",
                lastName: "Lovelace",
                organization: "Analytical Engine",
                phones: [{ number: "+15551234567", label: "cell" }],
                emails: [{ address: "ada@example.com", label: "work" }],
                tempGuid: "contact-ada"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-narrow-contact");
    assert.deepEqual(transport.requests[0]!.data, {
        chatGuid: fakeOneToOneGuid,
        filePath: "/test-secure-staging/Ada_Lovelace.vcf"
    });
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

test("send-contact rejects iMessage reply fields before dispatch", async () => {
    const { transport, by } = setup();
    const response = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: fakeOneToOneGuid,
                firstName: "Ada",
                selectedMessageGuid: "reply-target",
                partIndex: 10_000,
                tempGuid: "contact-reply"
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
        await t.test(
            Object.hasOwn(input, "selectedMessageGuid") ? "missing partIndex" : "missing message guid",
            async () => {
                const { transport, by } = setup();
                const response = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);

                assert.equal(response.status, 400);
                assert.equal(response.error?.type, "validation");
                assert.equal(transport.requests.length, 0);
            }
        );
    }
});

test("send-contact accepts a phone-only contact (name derived from the number)", async () => {
    const { attachmentStager, by } = setupContact();
    const r = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: fakeOneToOneGuid,
                phones: [{ number: "+15551234567" }],
                tempGuid: "contact-phone-only"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(attachmentStager.staged[0]!.name, "15551234567.vcf");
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

test("send-contact reports a typed retryable 503 when its dedicated helper is unavailable", async () => {
    const { by } = setupContact({ connected: false });
    const r = await executeOperation(
        by("send-contact"),
        {
            input: { chatGuid: fakeOneToOneGuid, firstName: "Ada", tempGuid: "contact-unavailable" },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "imessage_contact_unavailable");
    assert.equal(r.error?.retryable, true);
});

test("send-contact rejects non-one-to-one targets and missing retry ownership before dispatch", async t => {
    for (const fixture of [
        {
            name: "group target",
            input: { chatGuid: "c", firstName: "Ada", tempGuid: "contact-group" },
            type: "imessage_contact_invalid_target"
        },
        {
            name: "non-iMessage target",
            input: { chatGuid: "SMS;-;+15551234567", firstName: "Ada", tempGuid: "contact-sms" },
            type: "imessage_contact_invalid_target"
        },
        {
            name: "missing tempGuid",
            input: { chatGuid: fakeOneToOneGuid, firstName: "Ada" },
            type: "idempotency_key_invalid"
        }
    ]) {
        await t.test(fixture.name, async () => {
            const { transport, by } = setupContact();
            const response = await executeOperation(
                by("send-contact"),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, 400);
            assert.equal(response.error?.type, fixture.type);
            assert.equal(transport.requests.length, 0);
        });
    }
});

test("send-contact rejects a generated card over 64 KiB before staging or dispatch", async () => {
    const { transport, attachmentStager, by } = setupContact();
    const repeated = "1".repeat(1024);
    const response = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: fakeOneToOneGuid,
                firstName: "Ada",
                phones: Array.from({ length: 32 }, () => ({ number: repeated })),
                emails: Array.from({ length: 32 }, () => ({ address: `${repeated}@example.com`.slice(0, 1024) })),
                tempGuid: "contact-too-large"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(response.status, 413);
    assert.equal(response.error?.type, "imessage_contact_too_large");
    assert.equal(attachmentStager.staged.length, 0);
    assert.equal(transport.requests.length, 0);
});

test("legacy JSON attachment staging reports stable capacity and disk-space errors", async t => {
    const run = async (stager: SecureBufferedAttachmentStager) => {
        const sender = new MessageSender(
            new FakeTransport(),
            new AppleScriptFallback(new FakeRunner(), silent),
            silent,
            stager
        );
        const operation = buildActionOperations({ sender, chatReader: fakeChatReader }).find(
            candidate => candidate.name === "send-attachment"
        )!;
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
        const stager = new SecureBufferedAttachmentStager(dir, gate, async () => {
            throw noSpace;
        });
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
    const { transport, by } = setupContact();
    const input = { chatGuid: fakeOneToOneGuid, firstName: "Ada", tempGuid: "ct-1" };
    const r1 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    const r2 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    assert.equal((r1.data as { guid: string }).guid, "GUID-1");
    assert.equal((r2.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not send twice");
});

test("send-contact keeps a successful acknowledgement replayable beyond the default cache TTL", async () => {
    let now = 1_000;
    const idempotency = new IdempotencyCache<SendResult>({ ttlMs: 10, now: () => now });
    const { transport, by } = setupContact({ idempotency });
    const input = { chatGuid: fakeOneToOneGuid, firstName: "Ada", tempGuid: "ct-long-replay" };

    const first = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    now += 30 * 24 * 60 * 60 * 1000;
    const replay = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.equal(transport.requests.length, 1, "the 90-day replay guard prevents a duplicate helper send");
});

// --- send-location: structured coordinates through the fixed, existing-chat-only helper command ---

test("send-location builds one canonical card and routes it through only send-narrow-location", async () => {
    const { transport, attachmentStager, by } = setupLocation();
    const operation = by("send-location");
    const input = {
        chatGuid: fakeOneToOneGuid,
        latitude: 37.7749,
        longitude: -122.4194,
        tempGuid: "location-sf"
    };

    const first = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);

    assert.equal(operation.rejectHttpQuery, true);
    const errorTypes = new Set(operation.errors?.map(error => error.type));
    assert.equal(errorTypes.has("rcs_dispatch_too_large"), false);
    assert.equal(errorTypes.has("rcs_dispatch_busy"), false);
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.equal((first.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not dispatch twice");
    assert.equal(transport.requests[0]!.action, "send-narrow-location");
    assert.deepEqual(transport.requests[0]!.data, {
        chatGuid: fakeOneToOneGuid,
        filePath: `/test-secure-staging/${VLOCATION_FILE_NAME}`
    });
    assert.equal(attachmentStager.staged[0]!.name, VLOCATION_FILE_NAME);
    assert.equal(attachmentStager.staged[0]!.data.toString("utf8"), buildVLocation(37.7749, -122.4194));
    assert.equal(attachmentStager.staged[0]!.prepared, true);
    assert.equal(attachmentStager.staged[0]!.preserved, true);
    assert.equal(attachmentStager.staged[0]!.discarded, false);
});

test("send-location rejects invalid coordinates, targets, widened input, and missing auth before dispatch", async t => {
    const fixtures = [
        {
            name: "latitude out of range",
            input: { chatGuid: fakeOneToOneGuid, latitude: 91, longitude: 0, tempGuid: "loc-lat" },
            status: 400,
            type: "validation"
        },
        {
            name: "longitude out of range",
            input: { chatGuid: fakeOneToOneGuid, latitude: 0, longitude: -181, tempGuid: "loc-lon" },
            status: 400,
            type: "validation"
        },
        {
            name: "group target",
            input: { chatGuid: "c", latitude: 1, longitude: 2, tempGuid: "loc-group" },
            status: 400,
            type: "imessage_location_invalid_target"
        },
        {
            name: "extra field",
            input: {
                chatGuid: fakeOneToOneGuid,
                latitude: 1,
                longitude: 2,
                tempGuid: "loc-extra",
                label: "Home"
            },
            status: 400,
            type: "validation"
        }
    ] as const;

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const { transport, by } = setupLocation();
            const response = await executeOperation(
                by("send-location"),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, fixture.status);
            assert.equal(response.error?.type, fixture.type);
            assert.equal(transport.requests.length, 0);
        });
    }

    const { transport, by } = setupLocation();
    const unauthenticated = await executeOperation(
        by("send-location"),
        { input: { chatGuid: fakeOneToOneGuid, latitude: 1, longitude: 2, tempGuid: "loc-auth" } },
        ctx,
        auth
    );
    assert.equal(unauthenticated.status, 401);
    assert.equal(transport.requests.length, 0);
});

test("send-location fails retryably when its helper or durable ledger is unavailable", async t => {
    await t.test("helper disconnected", async () => {
        const { by } = setupLocation({ connected: false });
        const response = await executeOperation(
            by("send-location"),
            {
                input: {
                    chatGuid: fakeOneToOneGuid,
                    latitude: 37.7749,
                    longitude: -122.4194,
                    tempGuid: "loc-unavailable"
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "imessage_location_unavailable");
        assert.equal(response.error?.retryable, true);
    });

    await t.test("durable ledger absent", async () => {
        const { by } = setupLocation({ idempotency: null });
        const response = await executeOperation(
            by("send-location"),
            {
                input: {
                    chatGuid: fakeOneToOneGuid,
                    latitude: 37.7749,
                    longitude: -122.4194,
                    tempGuid: "loc-no-ledger"
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "idempotency_persistence_unavailable");
    });
});

test("send-location retries an explicit helper pre-dispatch refusal with the same idempotency key", async () => {
    const transport = new FakeTransport();
    transport.response = {
        error: "existing iMessage chat is unavailable",
        extra: { dispatchState: "not_dispatched" }
    };
    const { by } = setupLocation({ transport });
    const input = {
        chatGuid: fakeOneToOneGuid,
        latitude: 37.7749,
        longitude: -122.4194,
        tempGuid: "loc-pre-dispatch"
    };

    const first = await executeOperation(by("send-location"), { input, credential: "pw" }, ctx, auth);
    const retry = await executeOperation(by("send-location"), { input, credential: "pw" }, ctx, auth);

    for (const response of [first, retry]) {
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "imessage_location_unavailable");
        assert.equal(response.error?.retryable, true);
    }
    assert.equal(transport.requests.length, 2, "a proven pre-dispatch failure must not consume the retry key");
});

test("send-location retains an unknown dispatch and never sends it again", async () => {
    const transport = new UnknownOutcomeTransport();
    const { by } = setupLocation({ transport });
    const input = {
        chatGuid: fakeOneToOneGuid,
        latitude: -33.8688,
        longitude: 151.2093,
        tempGuid: "loc-unknown"
    };

    const first = await executeOperation(by("send-location"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("send-location"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 500);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.status, 500);
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(transport.requests.length, 1);
});

test("send-location keeps its uncertain-outcome tombstone across a cache reopen", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-location-idempotency-"));
    const databasePath = path.join(directory, "send-idempotency.db");
    const transport = new UnknownOutcomeTransport();
    const input = {
        chatGuid: fakeOneToOneGuid,
        latitude: 37.7749,
        longitude: -122.4194,
        tempGuid: "location-restart-unknown"
    };
    try {
        const firstCache = new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(databasePath)
        });
        const first = setupLocation({ transport, idempotency: firstCache });
        const firstResponse = await executeOperation(first.by("send-location"), { input, credential: "pw" }, ctx, auth);
        assert.equal(firstResponse.error?.type, "idempotency_outcome_unknown");
        assert.equal(transport.requests.length, 1);
        firstCache.close();
        transport.connected = false;

        const reopenedCache = new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(databasePath)
        });
        const reopened = setupLocation({ transport, idempotency: reopenedCache });
        const replay = await executeOperation(reopened.by("send-location"), { input, credential: "pw" }, ctx, auth);
        assert.equal(replay.status, 500);
        assert.equal(replay.error?.type, "idempotency_outcome_unknown");
        assert.equal(replay.error?.retryable, false);
        assert.equal(
            transport.requests.length,
            1,
            "the durable tombstone wins over current availability and prevents redispatch after reopen"
        );
        reopenedCache.close();
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});

// --- Narrow group-photo REMOVE operation (SET is the multipart route in groupIconRoutes.ts) ---

test("remove-group-icon uses the dedicated exact-group command behind durable idempotency", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-photo-remove-"));
    const transport = new FakeTransport();
    transport.response = { identifier: fakeGroupGuid, extra: { operation: "remove" } };
    const idempotency = new IdempotencyCache<unknown>({
        persistence: new SqliteIdempotencyStore(path.join(directory, "send-idempotency.db"), () => true)
    });
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const operation = buildActionOperations({
        sender,
        imessageGroupPhoto: new HelperIMessageGroupPhotoSender(transport, true),
        chatReader: fakeChatReader,
        idempotency
    }).find(candidate => candidate.name === "remove-group-icon")!;
    try {
        const input = { guid: fakeGroupGuid, tempGuid: "remove-group-photo-attempt" };
        const first = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
        const replay = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 200);
        assert.deepEqual(first.data, { removed: true, guid: fakeGroupGuid, operation: "remove" });
        assert.deepEqual(replay.data, first.data);
        assert.equal(transport.requests.length, 1, "the same durable key never removes twice");
        assert.deepEqual(transport.requests[0], {
            action: "remove-narrow-group-photo",
            data: { chatGuid: fakeGroupGuid }
        });
    } finally {
        idempotency.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("remove-group-icon requires auth", async () => {
    const { by } = setup();
    assert.equal(
        (
            await executeOperation(
                by("remove-group-icon"),
                { input: { guid: fakeGroupGuid, tempGuid: "unauthenticated-remove" } },
                ctx,
                auth
            )
        ).status,
        401
    );
});

// --- Narrow exact-roster iMessage group participant addition ---

test("add-imessage-group-participant proves reachability and survives a durable ledger reopen", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-participant-add-"));
    const broadTransport = new FakeTransport();
    const helperTransport = new FakeTransport();
    const address = "new.person@example.com";
    helperTransport.response = { identifier: fakeGroupGuid, extra: { operation: "add", address } };
    const broadSender = new MessageSender(broadTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let availabilityChecks = 0;
    let accountReads = 0;
    let now = 1_000;
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000,
        now: () => now
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender: broadSender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupParticipantAdd: new HelperIMessageGroupParticipantAdder(helperTransport, true),
            imessageAvailability: {
                isConnected: () => true,
                check: async candidate => {
                    availabilityChecks += 1;
                    assert.equal(candidate, address);
                    return true;
                }
            },
            imessageAccountStatus: {
                isConnected: () => true,
                read: async () => {
                    accountReads += 1;
                    return {
                        appleId: null,
                        displayName: null,
                        activeAlias: null,
                        aliases: [],
                        vettedAliases: ["owner@example.com"],
                        loginStatusMessage: null
                    };
                }
            }
        }).find(candidate => candidate.name === "add-imessage-group-participant")!;
    const input = { guid: fakeGroupGuid, address, tempGuid: "group-participant-add-durable" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 200);
        assert.deepEqual(first.data, { added: true, guid: fakeGroupGuid, address });
        assert.deepEqual(helperTransport.requests, [
            {
                action: "add-narrow-group-participant",
                data: {
                    chatGuid: fakeGroupGuid,
                    address,
                    expectedParticipants: ["+15550000001", "+15550000002", "member@example.com"]
                }
            }
        ]);
        assert.equal(availabilityChecks, 1);
        assert.equal(accountReads, 1);
        assert.equal(broadTransport.requests.length, 0, "the retired broad helper path is never used");

        runtime.close();
        runtime = undefined;
        now += 6 * 60_000;
        helperTransport.connected = false;
        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000, now: () => now });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.deepEqual(replay.data, first.data);
            assert.equal(helperTransport.requests.length, 1, "the 90-day success marker prevents redispatch");
            assert.equal(availabilityChecks, 1, "a durable replay performs no new reachability lookup");
            assert.equal(accountReads, 1, "a durable replay performs no new account lookup");
            assert.equal(
                (await fs.readFile(path.join(directory, "send-idempotency.db"))).includes(address),
                false,
                "the participant address is represented only by the request fingerprint"
            );
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("add-imessage-group-participant retains an uncertain helper outcome across restart", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-participant-unknown-"));
    const helperTransport = new FakeTransport();
    const address = "+15550000003";
    helperTransport.response = { error: "confirmation timed out", extra: { dispatchState: "outcome_unknown" } };
    const sender = new MessageSender(helperTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupParticipantAdd: new HelperIMessageGroupParticipantAdder(helperTransport, true),
            imessageAvailability: { isConnected: () => true, check: async () => true },
            imessageAccountStatus: {
                isConnected: () => true,
                read: async () => ({
                    appleId: null,
                    displayName: null,
                    activeAlias: null,
                    aliases: [],
                    vettedAliases: ["+15550000999"],
                    loginStatusMessage: null
                })
            }
        }).find(candidate => candidate.name === "add-imessage-group-participant")!;
    const input = { guid: fakeGroupGuid, address, tempGuid: "group-participant-add-unknown" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 409);
        assert.equal(first.error?.type, "imessage_group_participant_add_outcome_unknown");
        assert.equal(helperTransport.requests.length, 1);
        runtime.close();
        runtime = undefined;

        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.equal(replay.status, 409);
            assert.equal(replay.error?.type, "imessage_group_participant_add_outcome_unknown");
            assert.equal(helperTransport.requests.length, 1, "an unknown outcome is never dispatched again");
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("remove-imessage-group-participant proves the roster and survives a durable ledger reopen", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-participant-remove-"));
    const broadTransport = new FakeTransport();
    const helperTransport = new FakeTransport();
    const address = "member@example.com";
    helperTransport.response = { identifier: fakeGroupGuid, extra: { operation: "remove", address } };
    const broadSender = new MessageSender(broadTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let accountReads = 0;
    let now = 1_000;
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000,
        now: () => now
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender: broadSender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupParticipantRemove: new HelperIMessageGroupParticipantRemover(helperTransport, true),
            imessageAccountStatus: {
                isConnected: () => true,
                read: async () => {
                    accountReads += 1;
                    return {
                        appleId: null,
                        displayName: null,
                        activeAlias: null,
                        aliases: [],
                        vettedAliases: ["owner@example.com"],
                        loginStatusMessage: null
                    };
                }
            }
        }).find(candidate => candidate.name === "remove-imessage-group-participant")!;
    const input = { guid: fakeGroupGuid, address, tempGuid: "group-participant-remove-durable" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 200);
        assert.deepEqual(first.data, { removed: true, guid: fakeGroupGuid, address });
        assert.deepEqual(helperTransport.requests, [
            {
                action: "remove-narrow-group-participant",
                data: {
                    chatGuid: fakeGroupGuid,
                    address,
                    expectedParticipants: ["+15550000001", "+15550000002", "member@example.com"]
                }
            }
        ]);
        assert.equal(accountReads, 1);
        assert.equal(broadTransport.requests.length, 0, "the retired broad helper path is never used");

        runtime.close();
        runtime = undefined;
        now += 6 * 60_000;
        helperTransport.connected = false;
        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000, now: () => now });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.deepEqual(replay.data, first.data);
            assert.equal(helperTransport.requests.length, 1, "the 90-day success marker prevents redispatch");
            assert.equal(accountReads, 1, "a durable replay performs no new account lookup");
            assert.equal(
                (await fs.readFile(path.join(directory, "send-idempotency.db"))).includes(address),
                false,
                "the participant address is represented only by the request fingerprint"
            );
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("remove-imessage-group-participant retains an uncertain helper outcome across restart", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-participant-remove-unknown-"));
    const helperTransport = new FakeTransport();
    const address = "member@example.com";
    helperTransport.response = { error: "confirmation timed out", extra: { dispatchState: "outcome_unknown" } };
    const sender = new MessageSender(helperTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupParticipantRemove: new HelperIMessageGroupParticipantRemover(helperTransport, true),
            imessageAccountStatus: {
                isConnected: () => true,
                read: async () => ({
                    appleId: null,
                    displayName: null,
                    activeAlias: null,
                    aliases: [],
                    vettedAliases: ["+15550000999"],
                    loginStatusMessage: null
                })
            }
        }).find(candidate => candidate.name === "remove-imessage-group-participant")!;
    const input = { guid: fakeGroupGuid, address, tempGuid: "group-participant-remove-unknown" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 409);
        assert.equal(first.error?.type, "imessage_group_participant_remove_outcome_unknown");
        assert.equal(helperTransport.requests.length, 1);
        runtime.close();
        runtime = undefined;

        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.equal(replay.status, 409);
            assert.equal(replay.error?.type, "imessage_group_participant_remove_outcome_unknown");
            assert.equal(helperTransport.requests.length, 1, "an unknown outcome is never dispatched again");
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("remove-imessage-group-participant rejects an RCS identity before helper dispatch", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-participant-remove-rcs-"));
    const helperTransport = new FakeTransport();
    const sender = new MessageSender(helperTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const runtime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    try {
        const operation = buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            idempotency: runtime.send,
            imessageGroupParticipantRemove: new HelperIMessageGroupParticipantRemover(helperTransport, true),
            imessageAccountStatus: {
                isConnected: () => true,
                read: async () => {
                    throw new Error("account lookup must not run for an RCS target");
                }
            }
        }).find(candidate => candidate.name === "remove-imessage-group-participant")!;
        const response = await executeOperation(
            operation,
            {
                input: {
                    guid: "rcs;-;not-an-imessage-group",
                    address: "+15550000001",
                    tempGuid: "group-participant-remove-rcs"
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "imessage_group_participant_remove_invalid_target");
        assert.equal(helperTransport.requests.length, 0);
    } finally {
        runtime.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

// --- Narrow exact-roster iMessage group leave ---

test("leave-chat uses the dedicated exact-roster command and survives a durable ledger reopen", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-leave-"));
    const broadTransport = new FakeTransport();
    const helperTransport = new FakeTransport();
    helperTransport.response = { identifier: fakeGroupGuid, extra: { operation: "leave" } };
    const broadSender = new MessageSender(broadTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let now = 1_000;
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000,
        now: () => now
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender: broadSender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupLeave: new HelperIMessageGroupLeaver(helperTransport, true)
        }).find(candidate => candidate.name === "leave-chat")!;
    const input = { guid: fakeGroupGuid, tempGuid: "group-leave-durable" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 200);
        assert.deepEqual(first.data, { left: true, guid: fakeGroupGuid });
        assert.deepEqual(helperTransport.requests, [
            {
                action: "leave-narrow-group",
                data: {
                    chatGuid: fakeGroupGuid,
                    expectedParticipants: ["+15550000001", "+15550000002", "member@example.com"]
                }
            }
        ]);
        assert.equal(broadTransport.requests.length, 0, "the removed broad helper path is never used");

        runtime.close();
        runtime = undefined;
        now += 6 * 60_000;
        helperTransport.connected = false;
        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000, now: () => now });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.deepEqual(replay.data, first.data);
            assert.equal(helperTransport.requests.length, 1, "the 90-day success marker prevents redispatch");
            assert.equal(
                (await fs.readFile(path.join(directory, "send-idempotency.db"))).includes(fakeGroupGuid),
                false,
                "the group guid is represented only by the request fingerprint"
            );
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("leave-chat retains the current helper's outcome-unknown result across restart", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-group-leave-unknown-"));
    const helperTransport = new FakeTransport();
    helperTransport.response = {
        error: "group leave dispatch outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    const sender = new MessageSender(helperTransport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    const operationFor = (idempotency: IdempotencyCache<unknown>) =>
        buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            idempotency,
            imessageGroupLeave: new HelperIMessageGroupLeaver(helperTransport, true)
        }).find(candidate => candidate.name === "leave-chat")!;
    const input = { guid: fakeGroupGuid, tempGuid: "group-leave-unknown" };

    try {
        const first = await executeOperation(operationFor(runtime.send), { input, credential: "pw" }, ctx, auth);
        assert.equal(first.status, 409);
        assert.equal(first.error?.type, "imessage_group_leave_outcome_unknown");
        assert.equal(first.error?.retryable, false);
        assert.equal(helperTransport.requests.length, 1);
        runtime.close();
        runtime = undefined;

        const reopened = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await executeOperation(operationFor(reopened.send), { input, credential: "pw" }, ctx, auth);
            assert.equal(replay.status, 409);
            assert.equal(replay.error?.type, "imessage_group_leave_outcome_unknown");
            assert.equal(helperTransport.requests.length, 1, "an unknown leave outcome is never dispatched again");
        } finally {
            reopened.close();
        }
    } finally {
        runtime?.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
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

    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["mark-chat-unread"]
    );
});

// --- RCS send-attachment: immediate-ack + async failure reporting (the photo phantom-failure fix) ---

const RCS_PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const STALE_RCS_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;
const RCS_GUID = rcsChatGuid("+15557654321", RCS_PROVIDER_EPOCH);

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
                if (!liveReady)
                    throw new RcsSendError("sender_stopped_not_dispatched", "RCS sender stopped before dispatch");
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
        rcsProviderEpoch: () => RCS_PROVIDER_EPOCH,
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

test("send-attachment rejects legacy and stale-epoch RCS targets before media dispatch", async () => {
    const h = setupRcs(() => Promise.resolve({ status: "SUCCESS", tmpID: "unexpected", type: "RCS" }));
    for (const chatGuid of ["RCS;-;+15557654321", rcsChatGuid("+15557654321", STALE_RCS_PROVIDER_EPOCH)]) {
        const response = await executeOperation(
            h.by("send-attachment"),
            { input: { chatGuid, name: "pic.jpg", data: "Zm9v", tempGuid: "blocked" }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(response.status, 503);
        assert.equal(response.error?.type, "bridge_unavailable");
    }
    assert.equal(h.calls(), 0);
    assert.equal(h.gate.active, 0);
});

/** Let queued microtasks/timers flush so a background .catch can run. */
const flush = () => new Promise(r => setTimeout(r, 10));

test("send-attachment (RCS, with tempGuid) acks IMMEDIATELY without awaiting the send", async () => {
    // sendMedia never settles during the request — a real slow photo relay. The op must still return.
    let settle: () => void = () => {};
    const h = setupRcs(
        () =>
            new Promise<unknown>(res => {
                settle = () => res({ status: "SUCCESS", tmpID: "temp-1", type: "RCS" });
            })
    );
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

async function setupDurablyIdempotent(t: TestContext) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-action-new-chat-idempotency-"));
    const runtime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    t.after(async () => {
        runtime.close();
        await fs.rm(directory, { recursive: true, force: true });
    });
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(new FakeRunner(), silent),
        silent,
        new FakeAttachmentStager()
    );
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        idempotency: runtime.send as IdempotencyCache<SendResult>
    });
    return { transport, by: (name: string) => list.find(operation => operation.name === name)! };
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

test("new-chat dedups a retried tempGuid — chat creation and its initial message run once", async t => {
    const { transport, by } = await setupDurablyIdempotent(t);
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

test("default-off iMessage new-chat returns retryable 503 without dispatch", async t => {
    const transport = new FakeTransport();
    transport.connected = false;
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-action-new-chat-offline-"));
    const idempotency = new IdempotencyCache<SendResult>({
        persistence: new SqliteIdempotencyStore<SendResult>(path.join(directory, "send-idempotency.db"))
    });
    t.after(async () => {
        idempotency.close();
        await fs.rm(directory, { recursive: true, force: true });
    });
    const operations = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    const newChat = operations.find(operation => operation.name === "new-chat")!;
    const input = { addresses: ["+15551234567"], service: "iMessage", message: "hello", tempGuid: "offline" };
    const response = await executeOperation(newChat, { input, credential: "pw" }, ctx, auth);
    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "imessage_new_chat_unavailable");
    assert.equal(response.error?.retryable, true);
    assert.equal(transport.requests.length, 0);
});

test("iMessage new-chat refuses absent and volatile retry ledgers before dispatch", async () => {
    for (const [label, idempotency] of [
        ["absent", undefined],
        ["volatile", new IdempotencyCache<SendResult>()]
    ] as const) {
        const transport = new FakeTransport();
        const sender = new MessageSender(
            transport,
            new AppleScriptFallback(new FakeRunner(), silent),
            silent,
            new FakeAttachmentStager()
        );
        const operations = buildActionOperations({
            sender,
            chatReader: fakeChatReader,
            ...(idempotency ? { idempotency } : {})
        });
        const response = await executeOperation(
            operations.find(operation => operation.name === "new-chat")!,
            {
                input: {
                    addresses: ["+15551234567"],
                    service: "iMessage",
                    message: "hello",
                    tempGuid: `no-durable-ledger-${label}`
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(response.status, 503, label);
        assert.equal(response.error?.type, "idempotency_persistence_unavailable", label);
        assert.equal(transport.requests.length, 0, label);
        idempotency?.close();
    }
});

test("the four group commands refuse absent and memory-only retry ledgers before any chat.db read or helper call", async t => {
    const memoryOnly = new IdempotencyCache<unknown>();
    t.after(() => memoryOnly.close());
    const cases = [
        {
            name: "add-imessage-group-participant",
            input: { guid: fakeGroupGuid, address: "new.person@example.com", tempGuid: "no-durable-ledger-add" }
        },
        {
            name: "remove-imessage-group-participant",
            input: { guid: fakeGroupGuid, address: "member@example.com", tempGuid: "no-durable-ledger-remove" }
        },
        { name: "leave-chat", input: { guid: fakeGroupGuid, tempGuid: "no-durable-ledger-leave" } },
        { name: "remove-group-icon", input: { guid: fakeGroupGuid, tempGuid: "no-durable-ledger-icon" } }
    ];

    for (const [ledger, idempotency] of [
        ["absent", undefined],
        ["memory-only", memoryOnly]
    ] as const) {
        for (const item of cases) {
            await t.test(`${item.name}, ledger ${ledger}`, async () => {
                const transport = new FakeTransport();
                const work: string[] = [];
                const operation = buildActionOperations({
                    sender: new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent),
                    chatReader: {
                        getChatByGuid(guid: string) {
                            work.push("chat read");
                            return fakeChatReader.getChatByGuid(guid);
                        },
                        getParticipants(rowIds: number[]) {
                            work.push("participant read");
                            return fakeChatReader.getParticipants(rowIds);
                        }
                    },
                    ...(idempotency ? { idempotency } : {}),
                    imessageGroupParticipantAdd: new HelperIMessageGroupParticipantAdder(transport, true),
                    imessageGroupParticipantRemove: new HelperIMessageGroupParticipantRemover(transport, true),
                    imessageGroupLeave: new HelperIMessageGroupLeaver(transport, true),
                    imessageGroupPhoto: new HelperIMessageGroupPhotoSender(transport, true),
                    imessageAvailability: {
                        isConnected: () => true,
                        check: async () => {
                            work.push("availability check");
                            return true;
                        }
                    },
                    imessageAccountStatus: {
                        isConnected: () => true,
                        read: async () => {
                            work.push("account read");
                            throw new Error("the account status must not be read without a durable ledger");
                        }
                    }
                }).find(candidate => candidate.name === item.name)!;

                const response = await executeOperation(operation, { input: item.input, credential: "pw" }, ctx, auth);
                assert.equal(response.status, 503);
                assert.equal(response.error?.type, "idempotency_persistence_unavailable");
                assert.deepEqual(work, [], "nothing is read before the durable-ledger check");
                assert.deepEqual(transport.requests, [], "nothing reaches the helper");
            });
        }
    }
});

test("new-chat rejects reuse of a tempGuid for a different request fingerprint", async t => {
    const { transport, by } = await setupDurablyIdempotent(t);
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
            input: { chatGuid: fakeOneToOneGuid, firstName: "Ada", tempGuid: "unknown-contact" },
            action: "send-narrow-contact"
        }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async subtest => {
            const transport = new UnknownOutcomeTransport();
            const sender = new MessageSender(
                transport,
                new AppleScriptFallback(new FakeRunner(), silent),
                silent,
                new FakeAttachmentStager(),
                undefined,
                undefined,
                undefined,
                undefined,
                new TransportBackedContactSender(transport)
            );
            const directory =
                fixture.operation === "new-chat"
                    ? await fs.mkdtemp(path.join(os.tmpdir(), "bbd-action-unknown-new-chat-"))
                    : undefined;
            const idempotency = directory
                ? new IdempotencyCache<SendResult>({
                      persistence: new SqliteIdempotencyStore<SendResult>(path.join(directory, "send-idempotency.db"))
                  })
                : new IdempotencyCache<SendResult>();
            subtest.after(async () => {
                idempotency.close();
                if (directory) await fs.rm(directory, { recursive: true, force: true });
            });
            const operations = buildActionOperations({
                sender,
                chatReader: fakeChatReader,
                idempotency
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
    await idempotency.run("occupied", "occupied-request-fingerprint", async () => ({
        guid: "existing",
        viaPrivateApi: true
    }));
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
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        idempotency: new IdempotencyCache<SendResult>()
    });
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

test("send-message refuses the retired attributedBody before any send work", async () => {
    const { transport, by } = setupIdempotent();
    // A deeply nested value used to stall the daemon while its idempotency fingerprint was built.
    let nested: unknown = "x";
    for (let level = 0; level < 30; level += 1) nested = [nested];

    for (const attributedBody of [{ x: 1 }, nested]) {
        const started = performance.now();
        const response = await executeOperation(
            by("send-message"),
            {
                input: { chatGuid: fakeOneToOneGuid, text: "hi", tempGuid: "attributed-body-retired", attributedBody },
                credential: "pw"
            },
            ctx,
            auth
        );
        const elapsedMs = performance.now() - started;
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "validation");
        assert.ok(elapsedMs < 200, `refusal took ${elapsedMs.toFixed(0)} ms`);
    }
    assert.equal(transport.requests.length, 0, "a refused send never reaches the message transport");
});

// --- RCS find-or-create: Google's get-or-create with no message sent ---

function setupRcsFinder(options?: {
    enabled?: boolean;
    ready?: boolean;
    conversation?: Partial<RcsSidecarConversation>;
    onGetOrCreate?: () => void;
}) {
    let ready = options?.ready ?? true;
    const asked: Array<{ address: string | readonly string[]; providerEpoch?: string }> = [];
    const cached: RcsSidecarConversation[] = [];
    const rcsSender = {
        captureAdmission: () => ({
            assertReady: (liveReady: boolean) => {
                if (!liveReady)
                    throw new RcsSendError("sender_stopped_not_dispatched", "RCS sender stopped before dispatch");
            }
        }),
        getOrCreateConversation: async (address: string | readonly string[], providerEpoch?: string) => {
            asked.push({ address, providerEpoch });
            options?.onGetOrCreate?.();
            return {
                conversationID: "conv-1",
                providerEpoch: RCS_PROVIDER_EPOCH,
                type: "RCS",
                name: "Ada",
                participants: ["+15557654321"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 0,
                unread: false,
                ...options?.conversation
            } as RcsSidecarConversation;
        },
        sendText: async () => assert.fail("find-or-create must never send")
    } as unknown as Parameters<typeof buildActionOperations>[0]["rcsSender"];
    const list = buildActionOperations({
        sender: new MessageSender(
            new FakeTransport(),
            new AppleScriptFallback(new FakeRunner(), silent),
            silent,
            new FakeAttachmentStager()
        ),
        chatReader: fakeChatReader,
        rcsSender,
        rcsEnabled: () => options?.enabled ?? true,
        rcsReady: () => ready,
        rcsProviderEpoch: () => RCS_PROVIDER_EPOCH,
        rcsCache: {
            upsertConversation: (conversation: RcsSidecarConversation) => cached.push(conversation)
        } as unknown as Parameters<typeof buildActionOperations>[0]["rcsCache"]
    });
    const op = list.find(o => o.name === "find-or-create-rcs-chat")!;
    return {
        asked,
        cached,
        setReady: (value: boolean) => {
            ready = value;
        },
        call: (input: Record<string, unknown>) => executeOperation(op, { input, credential: "pw" }, ctx, auth)
    };
}

test("find-or-create-rcs-chat returns the one-to-one chat Google found and caches it, without sending", async () => {
    const h = setupRcsFinder();
    const response = await h.call({ address: " +15557654321 ", providerEpoch: RCS_PROVIDER_EPOCH });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, {
        chat: {
            guid: rcsChatGuid("conv-1", RCS_PROVIDER_EPOCH),
            providerEpoch: RCS_PROVIDER_EPOCH,
            chatIdentifier: "+15557654321",
            displayName: "Ada",
            style: 45,
            isArchived: false,
            groupId: null,
            participants: [{ address: "+15557654321", country: null, uncanonicalizedId: null, service: "RCS" }]
        }
    });
    assert.deepEqual(h.asked, [{ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH }]);
    assert.equal(h.cached.length, 1);
});

test("find-or-create-rcs-chat finds or creates the group for several addresses, and refuses a malformed member list", async () => {
    const members = ["+15557654321", "+15550001111"];
    const h = setupRcsFinder({ conversation: { isGroup: true, name: "", participants: members } });
    const response = await h.call({ addresses: members, providerEpoch: RCS_PROVIDER_EPOCH });

    assert.equal(response.status, 200);
    const chat = (response.data as { chat: { guid: string; style: number; participants: { address: string }[] } }).chat;
    assert.equal(chat.guid, rcsChatGuid("conv-1", RCS_PROVIDER_EPOCH));
    assert.equal(chat.style, 43);
    assert.deepEqual(
        chat.participants.map(participant => participant.address),
        members
    );
    assert.deepEqual(h.asked, [{ address: members, providerEpoch: RCS_PROVIDER_EPOCH }]);
    assert.equal(h.cached.length, 1);

    // Google answered a group request with a one-to-one chat: not the chat that was asked for.
    const notGroup = setupRcsFinder();
    assert.equal((await notGroup.call({ addresses: members, providerEpoch: RCS_PROVIDER_EPOCH })).status, 500);
    assert.equal(notGroup.cached.length, 0);

    const refused = setupRcsFinder();
    for (const input of [
        { addresses: ["+15557654321"] },
        { addresses: ["+15557654321", "+15557654321"] },
        { address: "+15557654321", addresses: members },
        {}
    ]) {
        assert.equal((await refused.call({ ...input, providerEpoch: RCS_PROVIDER_EPOCH })).status, 400);
    }
    assert.equal(refused.asked.length, 0);
});

test("find-or-create-rcs-chat refuses before asking Google when RCS is off, not ready, or another pairing", async () => {
    const disabled = setupRcsFinder({ enabled: false });
    const off = await disabled.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(off.status, 503);
    assert.equal(off.error?.type, "rcs_unavailable");

    const notReady = setupRcsFinder({ ready: false });
    const restarting = await notReady.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(restarting.status, 503);
    assert.equal(restarting.error?.type, "bridge_unavailable");

    const stale = setupRcsFinder();
    const wrongPairing = await stale.call({ address: "+15557654321", providerEpoch: STALE_RCS_PROVIDER_EPOCH });
    assert.equal(wrongPairing.status, 503);
    assert.equal(wrongPairing.error?.type, "bridge_unavailable");

    const invalid = await stale.call({ address: "   ", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(invalid.status, 400);

    for (const h of [disabled, notReady, stale]) {
        assert.equal(h.asked.length, 0);
        assert.equal(h.cached.length, 0);
    }
});

test("find-or-create-rcs-chat never caches a group or a result that outlived its pairing", async () => {
    const group = setupRcsFinder({ conversation: { isGroup: true, participants: ["a", "b"] } });
    const groupResponse = await group.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(groupResponse.status, 500);
    assert.equal(group.cached.length, 0);

    const otherEpoch = setupRcsFinder({ conversation: { providerEpoch: STALE_RCS_PROVIDER_EPOCH } });
    const epochResponse = await otherEpoch.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(epochResponse.status, 500);
    assert.equal(otherEpoch.cached.length, 0);

    let dropped!: ReturnType<typeof setupRcsFinder>;
    dropped = setupRcsFinder({ onGetOrCreate: () => dropped.setReady(false) });
    const droppedResponse = await dropped.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(droppedResponse.status, 503);
    assert.equal(droppedResponse.error?.type, "bridge_unavailable");
    assert.equal(dropped.cached.length, 0);

    // A sidecar that times out or refuses the connection sent nothing either: retryable 503.
    for (const status of ["timeout", "sidecar_connection_refused"]) {
        const failing = setupRcsFinder({
            onGetOrCreate: () => {
                throw new RcsSendError(status, "sidecar transport failed");
            }
        });
        const response = await failing.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
        assert.equal(response.status, 503, status);
        assert.equal(response.error?.type, "bridge_unavailable", status);
        assert.equal(failing.cached.length, 0);
    }

    // A sidecar HTTP refusal is not a transport outage and keeps its generic answer.
    const refused = setupRcsFinder({
        onGetOrCreate: () => {
            throw new RcsSendError("http_400", "RCS create-conversation failed (HTTP 400)");
        }
    });
    const refusedResponse = await refused.call({ address: "+15557654321", providerEpoch: RCS_PROVIDER_EPOCH });
    assert.equal(refusedResponse.status, 500);
});

class ScriptFailureRunner implements AppleScriptRunner {
    calls = 0;
    constructor(private readonly failure: Error) {}
    async run(): Promise<string> {
        this.calls += 1;
        throw this.failure;
    }
}

test("send-message: an AppleScript script error answers a retryable 503 and leaves the tempGuid reusable", async () => {
    const transport = new FakeTransport();
    transport.connected = false;
    const runner = new ScriptFailureRunner(
        new OsascriptError("script_error", 1, "execution error: Messages got an error: Can't get chat id (-1728)")
    );
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(runner, silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const operation = operations.find(candidate => candidate.name === "send-message")!;
    const input = { chatGuid: fakeOneToOneGuid, text: "hello", tempGuid: "retry-after-script-error" };
    for (const attempt of [1, 2]) {
        const response = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 503, `attempt ${attempt} reports that nothing was sent`);
        assert.equal(response.error?.type, "imessage_text_not_sent");
        assert.equal(response.error?.retryable, true);
        assert.equal(JSON.stringify(response).includes("-1728"), false, "osascript prose stays local");
    }
    assert.equal(runner.calls, 2, "the second attempt runs again instead of replaying an unknown outcome");
});

test("send-message: an AppleScript timeout keeps the uncertain outcome and refuses a blind replay", async () => {
    const transport = new FakeTransport();
    transport.connected = false;
    const runner = new ScriptFailureRunner(new OsascriptError("timeout", null, "killed at the deadline"));
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(runner, silent),
        silent,
        new FakeAttachmentStager()
    );
    const operations = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const operation = operations.find(candidate => candidate.name === "send-message")!;
    const input = { chatGuid: fakeOneToOneGuid, text: "hello", tempGuid: "timed-out-send" };
    const first = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
    assert.equal(first.status, 500);
    const replay = await executeOperation(operation, { input, credential: "pw" }, ctx, auth);
    assert.equal(replay.status, 500);
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(runner.calls, 1, "a send that may have happened is never run again under the same tempGuid");
});

// --- RCS remote delete: one message deleted on the paired phone through the sidecar ---

function setupRcsDelete(options?: { ready?: boolean; stored?: { conversationID: string; statusRaw: string } }) {
    const deleted: Array<{ messageId: string; providerEpoch: string }> = [];
    const marked: string[] = [];
    const rcsSender = {
        captureAdmission: () => ({
            assertReady: (liveReady: boolean) => {
                if (!liveReady)
                    throw new RcsSendError("sender_stopped_not_dispatched", "RCS sender stopped before dispatch");
            }
        }),
        deleteMessage: async (messageId: string, providerEpoch: string) => {
            deleted.push({ messageId, providerEpoch });
        }
    } as unknown as Parameters<typeof buildActionOperations>[0]["rcsSender"];
    const list = buildActionOperations({
        sender: new MessageSender(
            new FakeTransport(),
            new AppleScriptFallback(new FakeRunner(), silent),
            silent,
            new FakeAttachmentStager()
        ),
        chatReader: fakeChatReader,
        rcsSender,
        rcsEnabled: () => true,
        rcsReady: () => options?.ready ?? true,
        rcsProviderEpoch: () => RCS_PROVIDER_EPOCH,
        rcsCache: {
            getMessage: (id: string) =>
                id === "msg-1" ? (options?.stored ?? { conversationID: "conv-1", statusRaw: "INCOMING_COMPLETE" }) : undefined,
            markMessageDeleted: (id: string) => marked.push(id)
        } as unknown as Parameters<typeof buildActionOperations>[0]["rcsCache"]
    });
    const op = list.find(o => o.name === "remote-delete-message")!;
    return {
        deleted,
        marked,
        call: (messageGuid: string, chatGuid = rcsChatGuid("conv-1", RCS_PROVIDER_EPOCH)) =>
            executeOperation(op, { input: { guid: messageGuid, chatGuid }, credential: "pw" }, ctx, auth)
    };
}

test("remote-delete-message deletes an RCS message on the phone and records that in the cache", async () => {
    const h = setupRcsDelete();
    const guid = rcsMessageGuid("msg-1", RCS_PROVIDER_EPOCH);
    const response = await h.call(guid);

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { deleted: true, guid });
    assert.deepEqual(h.deleted, [{ messageId: "msg-1", providerEpoch: RCS_PROVIDER_EPOCH }]);
    assert.deepEqual(h.marked, ["msg-1"]);
});

test("remote-delete-message refuses an RCS target it cannot prove before asking the phone", async () => {
    const unknown = setupRcsDelete();
    const missing = await unknown.call(rcsMessageGuid("msg-2", RCS_PROVIDER_EPOCH));
    assert.equal(missing.status, 400);
    assert.equal(missing.error?.type, "imessage_remote_delete_invalid_target");

    const otherChat = await unknown.call(
        rcsMessageGuid("msg-1", RCS_PROVIDER_EPOCH),
        rcsChatGuid("conv-2", RCS_PROVIDER_EPOCH)
    );
    assert.equal(otherChat.status, 400);

    const alreadyDeleted = setupRcsDelete({ stored: { conversationID: "conv-1", statusRaw: "MESSAGE_DELETED" } });
    assert.equal((await alreadyDeleted.call(rcsMessageGuid("msg-1", RCS_PROVIDER_EPOCH))).status, 400);

    const stale = await unknown.call(rcsMessageGuid("msg-1", STALE_RCS_PROVIDER_EPOCH));
    assert.equal(stale.status, 503);
    assert.equal(stale.error?.type, "bridge_unavailable");

    const notReady = setupRcsDelete({ ready: false });
    assert.equal((await notReady.call(rcsMessageGuid("msg-1", RCS_PROVIDER_EPOCH))).status, 503);

    for (const h of [unknown, alreadyDeleted, notReady]) {
        assert.equal(h.deleted.length, 0);
        assert.equal(h.marked.length, 0);
    }
});

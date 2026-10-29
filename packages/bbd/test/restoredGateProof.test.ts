import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { mountRestoredAttachmentsRoute } from "../src/api/restoredAttachmentsRoute";
import { SecureBufferedAttachmentStager, UploadConcurrencyGate } from "../src/api/uploadStaging";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import {
    createIMessageRestoredFeatureGate,
    IMESSAGE_RESTORED_FEATURES,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import type { IMessageRestoredSenders } from "../src/private-api/IMessageRestoredSenders";
import { HelperIMessageTapbackSender } from "../src/private-api/IMessageTapbackSender";
import { HelperIMessagePartReplySender } from "../src/private-api/IMessagePartReplySender";
import { HelperIMessageGroupEditSender } from "../src/private-api/IMessageGroupEditSender";
import { HelperIMessageGroupUnsendSender } from "../src/private-api/IMessageGroupUnsendSender";
import { HelperIMessageGroupEffectSender } from "../src/private-api/IMessageGroupEffectSender";
import { HelperIMessageGroupReadStateSender } from "../src/private-api/IMessageGroupReadStateSender";
import { HelperIMessageGroupContactSender } from "../src/private-api/IMessageGroupContactSender";
import { HelperIMessageGroupLocationSender } from "../src/private-api/IMessageGroupLocationSender";
import { HelperIMessageAttachmentsSender } from "../src/private-api/IMessageAttachmentsSender";
import { HelperIMessageSubjectSender } from "../src/private-api/IMessageSubjectSender";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";
import { HelperIMessageReplySender } from "../src/private-api/IMessageReplySender";
import { HelperIMessageReadStateSender } from "../src/private-api/IMessageReadStateSender";
import { HelperIMessageEditSender } from "../src/private-api/IMessageEditSender";
import { HelperIMessageUnsendSender } from "../src/private-api/IMessageUnsendSender";
import { HelperIMessageEffectSender } from "../src/private-api/IMessageEffectSender";
import { HelperIMessageGroupRenameSender } from "../src/private-api/IMessageGroupRenameSender";
import { HelperIMessageMentionSender } from "../src/private-api/IMessageMentionSender";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

/**
 * The FP-006 three-way gate: a listed helper build AND the owner setting AND a connected helper.
 * Each guard ALONE must keep every new server-info switch false and refuse every new route and every
 * group/part/emoji/subject/any;+; acceptance, with nothing new reaching the helper.
 */

const silent = createConsoleLogger("fp006-gate-proof", { level: "fatal" });
const DIGEST = "c".repeat(64);
const GROUP = "any;+;chat123456";
const DIRECT = "any;-;+15551234567";
const TARGET = "11111111-2222-3333-4444-555555555555";
const BOUNDARY = "----fp006-gate-boundary";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

type Scenario = "all-on" | "empty-digest-list" | "owner-off" | "helper-disconnected";

class KnobTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    constructor(private readonly connected: () => boolean) {}
    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        const data = request.data as { chatGuid: string; messageGuid?: string };
        if (request.action.includes("edit") || request.action.includes("unsend")) {
            return { identifier: data.messageGuid! };
        }
        if (request.action.startsWith("mark-narrow-group")) {
            return { identifier: data.chatGuid, extra: { chatGuid: data.chatGuid } };
        }
        if (request.action === "rename-narrow-group") {
            return { identifier: data.chatGuid, extra: { displayName: (request.data as { newName: string }).newName } };
        }
        if (request.action === "send-narrow-mention") return { identifier: "new-message-guid" };
        return { identifier: "new-message-guid", extra: { chatGuid: data.chatGuid } };
    }
    isConnected(): boolean {
        return this.connected();
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

function scenarioGate(scenario: Scenario, transport: KnobTransport): IMessageRestoredFeatureGate {
    return createIMessageRestoredFeatureGate({
        helperSha256: DIGEST,
        ownerEnabled: () => scenario !== "owner-off",
        helperConnected: () => transport.isConnected(),
        // "empty-digest-list" uses the production list, which is empty until the owner pins a build.
        ...(scenario === "empty-digest-list" ? {} : { admittedSha256s: new Set([DIGEST]) })
    });
}

async function harness(scenario: Scenario) {
    const transport = new KnobTransport(() => scenario !== "helper-disconnected");
    const gate = scenarioGate(scenario, transport);
    const stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fp006-gate-")));
    const restored: IMessageRestoredSenders = {
        gate,
        tapback: new HelperIMessageTapbackSender(transport, gate),
        partReply: new HelperIMessagePartReplySender(transport, gate),
        groupEdit: new HelperIMessageGroupEditSender(transport, gate),
        groupUnsend: new HelperIMessageGroupUnsendSender(transport, gate),
        groupEffect: new HelperIMessageGroupEffectSender(transport, gate),
        groupReadState: new HelperIMessageGroupReadStateSender(transport, gate),
        groupContact: new HelperIMessageGroupContactSender(transport, stagingDir, gate),
        groupLocation: new HelperIMessageGroupLocationSender(transport, stagingDir, gate),
        attachments: new HelperIMessageAttachmentsSender(transport, stagingDir, gate),
        subject: new HelperIMessageSubjectSender(transport, gate)
    };
    // The reviewed broad transport is retired in production; keep it disconnected here too so a
    // refused request can never fall back to a generic command.
    const broad = new KnobTransport(() => false);
    const sender = new MessageSender(
        broad,
        new AppleScriptFallback({ run: async () => "" } as never, silent),
        silent,
        new SecureBufferedAttachmentStager(stagingDir, new UploadConcurrencyGate()),
        undefined,
        undefined,
        new HelperIMessageReactionSender(transport),
        undefined,
        undefined,
        new HelperIMessageReplySender(transport),
        undefined,
        restored
    );
    const idempotency = new IdempotencyCache<SendResult>({
        persistence: new SqliteIdempotencyStore<SendResult>(path.join(stagingDir, "ledger.sqlite"))
    });
    const chatReader = {
        getChatByGuid: (guid: string) => ({
            ROWID: 1,
            guid,
            service_name: "iMessage",
            style: guid.includes(";+;") ? 43 : 45
        }),
        getParticipants: () =>
            new Map<number, Record<string, unknown>[]>([
                [
                    1,
                    [
                        { id: "a@example.com", service: "iMessage" },
                        { id: "b@example.com", service: "iMessage" }
                    ]
                ]
            ]),
        isMessageEligibleForEdit: () => true,
        isMessageEligibleForUnsend: () => true,
        hasMessageInChat: () => true
    };
    const operations = buildActionOperations({
        sender,
        chatReader,
        idempotency,
        imessageReadState: new HelperIMessageReadStateSender(transport, true),
        imessageEdit: new HelperIMessageEditSender(transport, true),
        imessageUnsend: new HelperIMessageUnsendSender(transport, true),
        imessageEffect: new HelperIMessageEffectSender(transport, true),
        imessageGroupRename: new HelperIMessageGroupRenameSender(transport, true, () => gate.acceptsAnyGroupPrefix()),
        imessageMention: new HelperIMessageMentionSender(transport, true, () => gate.acceptsAnyGroupPrefix())
    } as Parameters<typeof buildActionOperations>[0]);
    const run = (name: string, input: Record<string, unknown>) =>
        executeOperation(
            operations.find(operation => operation.name === name)!,
            { input, credential: "pw" },
            { logger: silent },
            { password: "pw" }
        );

    const store = new InMemoryConfigStore();
    const serverInfo = buildCoreOperations({
        configStore: store,
        configService: {
            snapshot: () => ({
                authority: { generation: "00000000-0000-4000-8000-000000000002", revision: 0 },
                config: structuredClone(store.getConfig())
            })
        },
        version: "2.0.38",
        now: () => 1_800_000_000_000,
        supportsIMessageRestoredFeature: feature => gate.isEnabled(feature)
    } as Parameters<typeof buildCoreOperations>[0]).find(operation => operation.name === "server-info")!;
    const info = async () =>
        (await executeOperation(serverInfo, { input: {}, credential: "pw" }, { logger: silent }, { password: "pw" }))
            .data as Record<string, unknown>;

    const app = Fastify();
    app.register(fastifyMultipart, { throwFileSizeLimit: false });
    mountRestoredAttachmentsRoute(app, {
        sender,
        chatReader,
        idempotency,
        auth: { password: "pw" },
        logger: silent,
        uploadGate: new UploadConcurrencyGate(),
        imessageStagingDir: stagingDir
    });
    await app.ready();
    const upload = async (chatGuid: string, tempGuid: string) =>
        await app.inject({
            method: "POST",
            url: "/api/v1/message/attachments/upload",
            headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}`, authorization: "Bearer pw" },
            payload: Buffer.concat([
                Buffer.from(
                    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="chatGuid"\r\n\r\n${chatGuid}\r\n` +
                        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="tempGuid"\r\n\r\n${tempGuid}\r\n` +
                        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="a.png"\r\n` +
                        "Content-Type: image/png\r\n\r\n"
                ),
                PNG,
                Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
            ])
        });
    const close = async () => {
        await app.close();
        idempotency.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    };
    return { transport, broad, gate, run, info, upload, close };
}

/** Every new acceptance, each with its own tempGuid. Returns each request's HTTP status. */
async function exerciseEverything(h: Awaited<ReturnType<typeof harness>>): Promise<Record<string, number>> {
    const status: Record<string, number> = {};
    const record = async (label: string, result: Promise<{ status: number }>) => {
        status[label] = (await result).status;
    };
    await record(
        "group tapback",
        h.run("send-reaction", { chatGuid: GROUP, messageGuid: TARGET, reactionType: "love", partIndex: 0 })
    );
    await record(
        "emoji tapback",
        h.run("send-reaction", {
            chatGuid: DIRECT,
            messageGuid: TARGET,
            reactionType: "emoji",
            reactionEmoji: "🎉",
            partIndex: 0
        })
    );
    await record(
        "part tapback",
        h.run("send-reaction", { chatGuid: DIRECT, messageGuid: TARGET, reactionType: "like", partIndex: 1 })
    );
    await record(
        "group reply",
        h.run("send-message", {
            chatGuid: GROUP,
            text: "ok",
            selectedMessageGuid: TARGET,
            partIndex: 0,
            tempGuid: "r1"
        })
    );
    await record(
        "part reply",
        h.run("send-message", {
            chatGuid: DIRECT,
            text: "ok",
            selectedMessageGuid: TARGET,
            partIndex: 2,
            tempGuid: "r2"
        })
    );
    await record(
        "subject",
        h.run("send-message", { chatGuid: DIRECT, text: "Dinner?", subject: "Plans", tempGuid: "s1" })
    );
    await record("group edit", h.run("edit-message", { guid: TARGET, chatGuid: GROUP, editedText: "fixed" }));
    await record("group unsend", h.run("unsend-message", { guid: TARGET, chatGuid: GROUP }));
    await record(
        "group effect",
        h.run("send-imessage-effect", {
            chatGuid: GROUP,
            message: "yay",
            effectId: "com.apple.messages.effect.CKConfettiEffect",
            tempGuid: "e1"
        })
    );
    await record("group read", h.run("mark-chat-read", { guid: GROUP }));
    await record("group unread", h.run("mark-chat-unread", { guid: GROUP }));
    await record(
        "group contact",
        h.run("send-contact", {
            chatGuid: GROUP,
            firstName: "Ada",
            phones: [{ number: "+15551234567" }],
            tempGuid: "c1"
        })
    );
    await record(
        "group location",
        h.run("send-location", { chatGuid: GROUP, latitude: 1, longitude: 2, tempGuid: "l1" })
    );
    await record(
        "any;+; rename",
        h.run("rename-imessage-group", { guid: GROUP, displayName: "Weekend", tempGuid: "n1" })
    );
    await record(
        "any;+; mention",
        h.run("send-imessage-mention", {
            chatGuid: GROUP,
            message: "hi Ann",
            mentions: [{ start: 3, length: 3, address: "a@example.com" }],
            tempGuid: "m1"
        })
    );
    status["direct upload"] = (await h.upload(DIRECT, "u1")).statusCode;
    status["group upload"] = (await h.upload(GROUP, "u2")).statusCode;
    return status;
}

const NEW_OR_WIDENED_ACTIONS =
    /tapback|part-reply|group-message|group-effect|narrow-group-read|narrow-group-unread|group-contact|group-location|narrow-attachments|subject-message/;

test("positive control: with all three guards satisfied the switches and routes really do open", async () => {
    const h = await harness("all-on");
    try {
        const info = await h.info();
        for (const feature of IMESSAGE_RESTORED_FEATURES) assert.equal(info[feature], true, feature);
        assert.equal(h.gate.acceptsAnyGroupPrefix(), true);
        const status = await exerciseEverything(h);
        // Every acceptance is really open, so each refusal below is the gate's doing.
        for (const label of [
            "group tapback",
            "group reply",
            "part reply",
            "group contact",
            "group location",
            "any;+; rename",
            "any;+; mention",
            "emoji tapback",
            "part tapback",
            "subject",
            "group edit",
            "group unsend",
            "group effect",
            "group read",
            "group unread",
            "direct upload",
            "group upload"
        ]) {
            assert.equal(status[label], 200, `${label}: ${JSON.stringify(status)}`);
        }
        assert.ok(h.transport.requests.some(request => NEW_OR_WIDENED_ACTIONS.test(request.action)));
        assert.ok(
            h.transport.requests.some(
                request =>
                    request.action === "rename-narrow-group" &&
                    (request.data as { chatGuid: string }).chatGuid === GROUP
            ),
            "any;+; rename reaches the FP-006 build"
        );
    } finally {
        await h.close();
    }
});

for (const scenario of ["empty-digest-list", "owner-off", "helper-disconnected"] as const) {
    test(`${scenario} alone keeps every FP-006 switch false and refuses every new acceptance`, async () => {
        const h = await harness(scenario);
        try {
            const info = await h.info();
            for (const feature of IMESSAGE_RESTORED_FEATURES)
                assert.equal(info[feature], false, `${scenario}: ${feature}`);
            assert.equal(h.gate.acceptsAnyGroupPrefix(), false, `${scenario}: any;+;`);
            for (const feature of IMESSAGE_RESTORED_FEATURES) assert.equal(h.gate.isEnabled(feature), false);

            const status = await exerciseEverything(h);
            for (const [label, code] of Object.entries(status)) {
                assert.notEqual(code, 200, `${scenario}: ${label} was accepted (${JSON.stringify(status)})`);
            }
            const leaked = [...h.transport.requests, ...h.broad.requests].filter(
                request =>
                    NEW_OR_WIDENED_ACTIONS.test(request.action) ||
                    (request.data as { chatGuid?: string } | undefined)?.chatGuid === GROUP
            );
            assert.deepEqual(leaked, [], `${scenario}: nothing new or any;+; reached the helper`);
        } finally {
            await h.close();
        }
    });
}

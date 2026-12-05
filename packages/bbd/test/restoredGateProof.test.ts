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
import { HelperIMessageContactSender } from "../src/private-api/IMessageContactSender";
import { HelperIMessageLocationSender } from "../src/private-api/IMessageLocationSender";
import { HelperIMessageReadStateSender } from "../src/private-api/IMessageReadStateSender";
import { HelperIMessageEditSender } from "../src/private-api/IMessageEditSender";
import { HelperIMessageUnsendSender } from "../src/private-api/IMessageUnsendSender";
import { HelperIMessageEffectSender } from "../src/private-api/IMessageEffectSender";
import { HelperIMessageGroupRenameSender } from "../src/private-api/IMessageGroupRenameSender";
import { HelperIMessageMentionSender } from "../src/private-api/IMessageMentionSender";
import { HelperIMessageGroupPhotoSender } from "../src/private-api/IMessageGroupPhotoSender";
import { HelperIMessageGroupParticipantAdder } from "../src/private-api/IMessageGroupParticipantAdder";
import { HelperIMessageGroupParticipantRemover } from "../src/private-api/IMessageGroupParticipantRemover";
import { HelperIMessageGroupLeaver } from "../src/private-api/IMessageGroupLeaver";
import { HelperIMessageRemoteDeleteSender } from "../src/private-api/IMessageRemoteDeleteSender";
import { mountGroupIconRoute } from "../src/api/groupIconRoutes";
import { DecodingGroupIconImageValidator } from "../src/api/groupIconImageValidator";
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
const ICON_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg==",
    "base64"
);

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
        if (request.action === "set-narrow-group-photo")
            return { identifier: data.chatGuid, extra: { operation: "set" } };
        if (request.action === "remove-narrow-group-photo") {
            return { identifier: data.chatGuid, extra: { operation: "remove" } };
        }
        if (request.action === "add-narrow-group-participant" || request.action === "remove-narrow-group-participant") {
            const address = (request.data as { address: string }).address;
            return {
                identifier: data.chatGuid,
                extra: { operation: request.action.startsWith("add") ? "add" : "remove", address }
            };
        }
        if (request.action === "leave-narrow-group")
            return { identifier: data.chatGuid, extra: { operation: "leave" } };
        if (request.action === "delete-narrow-whole-message") {
            return { identifier: data.messageGuid!, data: { deleted: true } };
        }
        return { identifier: "new-message-guid", extra: { chatGuid: data.chatGuid } };
    }
    isConnected(): boolean {
        return this.connected();
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

function scenarioGate(scenario: Scenario): IMessageRestoredFeatureGate {
    return createIMessageRestoredFeatureGate({
        helperSha256: DIGEST,
        ownerEnabled: () => scenario !== "owner-off",
        // The socket below stays connected in every scenario, so in "helper-disconnected" only the
        // gate's own connection guard can refuse: removing that guard makes this case fail.
        helperConnected: () => scenario !== "helper-disconnected",
        // "empty-digest-list" uses the production list, which is empty until the owner pins a build.
        ...(scenario === "empty-digest-list" ? {} : { admittedSha256s: new Set([DIGEST]) })
    });
}

async function harness(scenario: Scenario) {
    const transport = new KnobTransport(() => true);
    const gate = scenarioGate(scenario);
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
        new HelperIMessageContactSender(transport, stagingDir),
        new HelperIMessageReplySender(transport),
        new HelperIMessageLocationSender(transport, stagingDir),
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
                        { id: "b@example.com", service: "iMessage" },
                        { id: "d@example.com", service: "iMessage" }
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
        imessageMention: new HelperIMessageMentionSender(transport, true, () => gate.acceptsAnyGroupPrefix()),
        imessageGroupPhoto: new HelperIMessageGroupPhotoSender(transport, true, () => gate.acceptsAnyGroupPrefix()),
        imessageGroupParticipantAdd: new HelperIMessageGroupParticipantAdder(transport, true, () =>
            gate.acceptsAnyGroupPrefix()
        ),
        imessageGroupParticipantRemove: new HelperIMessageGroupParticipantRemover(transport, true, () =>
            gate.acceptsAnyGroupPrefix()
        ),
        imessageGroupLeave: new HelperIMessageGroupLeaver(transport, true, () => gate.acceptsAnyGroupPrefix()),
        imessageRemoteDelete: new HelperIMessageRemoteDeleteSender(transport, true, () => gate.acceptsAnyGroupPrefix()),
        imessageAvailability: { isConnected: () => true, check: async () => true },
        imessageAccountStatus: {
            isConnected: () => true,
            read: async () => ({
                appleId: null,
                displayName: null,
                activeAlias: null,
                aliases: [],
                vettedAliases: ["owner@example.com"],
                loginStatusMessage: null
            })
        }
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
    const iconGate = new UploadConcurrencyGate();
    mountGroupIconRoute(app, {
        groupPhoto: new HelperIMessageGroupPhotoSender(transport, true, () => gate.acceptsAnyGroupPrefix()),
        acceptsAnyGroupPrefix: () => gate.acceptsAnyGroupPrefix(),
        chatReader,
        idempotency,
        auth: { password: "pw" },
        logger: silent,
        uploadGate: iconGate,
        imageValidator: new DecodingGroupIconImageValidator(),
        imessageStagingDir: stagingDir
    });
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
    const setIcon = async (chatGuid: string, tempGuid: string) => {
        const answer = await app.inject({
            method: "POST",
            url: `/api/v1/chat/${encodeURIComponent(chatGuid)}/icon`,
            headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}`, authorization: "Bearer pw" },
            payload: Buffer.concat([
                Buffer.from(
                    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="tempGuid"\r\n\r\n${tempGuid}\r\n` +
                        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="icon"; filename="icon.png"\r\n` +
                        "Content-Type: image/png\r\n\r\n"
                ),
                ICON_PNG,
                Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
            ])
        });
        return answer;
    };
    const close = async () => {
        await app.close();
        idempotency.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    };
    return { transport, broad, gate, run, info, upload, setIcon, close };
}

/** Every new acceptance, each with its own tempGuid. Returns each answer as "status error-type". */
async function exerciseEverything(h: Awaited<ReturnType<typeof harness>>): Promise<Record<string, string>> {
    const status: Record<string, string> = {};
    const record = async (label: string, result: Promise<{ status: number; error?: { type?: string } }>) => {
        const answer = await result;
        status[label] = `${answer.status} ${answer.error?.type ?? ""}`.trim();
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
    await record("any;+; photo remove", h.run("remove-group-icon", { guid: GROUP, tempGuid: "p1" }));
    await record(
        "any;+; participant add",
        h.run("add-imessage-group-participant", { guid: GROUP, address: "c@example.com", tempGuid: "pa1" })
    );
    await record(
        "any;+; participant remove",
        h.run("remove-imessage-group-participant", { guid: GROUP, address: "d@example.com", tempGuid: "pr1" })
    );
    await record("any;+; leave", h.run("leave-chat", { guid: GROUP, tempGuid: "lv1" }));
    await record("any;+; group delete", h.run("remote-delete-message", { guid: TARGET, chatGuid: GROUP }));
    {
        const answer = await h.setIcon(GROUP, "ps1");
        const type = answer.statusCode === 200 ? "" : ` ${answer.json().error?.type ?? ""}`;
        status["any;+; photo set"] = `${answer.statusCode}${type}`.trimEnd();
    }
    for (const [label, chatGuid, tempGuid] of [
        ["direct upload", DIRECT, "u1"],
        ["group upload", GROUP, "u2"]
    ] as const) {
        const answer = await h.upload(chatGuid, tempGuid);
        const type = answer.statusCode === 200 ? "" : ` ${answer.json().error?.type ?? ""}`;
        status[label] = `${answer.statusCode}${type}`.trimEnd();
    }
    return status;
}

/**
 * The exact refusal (HTTP status and error type) for each acceptance while any one guard is closed.
 * Subject keeps its pre-FP-006 answer: the retired broad text path refuses it with a 500.
 */
const EXPECTED_REFUSALS: Record<string, string> = {
    "group tapback": "400 validation",
    "emoji tapback": "400 validation",
    "part tapback": "400 validation",
    "group reply": "400 imessage_reply_invalid_target",
    "part reply": "400 validation",
    subject: "500 internal_error",
    "group edit": "400 imessage_edit_invalid_target",
    "group unsend": "400 imessage_unsend_invalid_target",
    "group effect": "400 imessage_effect_invalid_target",
    "group read": "400 imessage_read_state_invalid_target",
    "group unread": "400 imessage_read_state_invalid_target",
    "group contact": "400 imessage_contact_invalid_target",
    "group location": "400 imessage_location_invalid_target",
    "any;+; rename": "400 imessage_group_rename_invalid_target",
    "any;+; mention": "400 imessage_mention_invalid_target",
    "any;+; photo set": "400 imessage_group_photo_invalid_target",
    "any;+; photo remove": "400 imessage_group_photo_invalid_target",
    "any;+; participant add": "400 imessage_group_participant_add_invalid_target",
    "any;+; participant remove": "400 imessage_group_participant_remove_invalid_target",
    "any;+; leave": "400 imessage_group_leave_invalid_target",
    "any;+; group delete": "400 imessage_remote_delete_invalid_target",
    "direct upload": "503 imessage_restored_send_unavailable",
    "group upload": "503 imessage_restored_send_unavailable"
};

const NEW_OR_WIDENED_ACTIONS =
    /tapback|part-reply|group-message|group-effect|narrow-group-read|narrow-group-unread|group-contact|group-location|narrow-attachments|subject-message/;

test("positive control: with all three guards satisfied the switches and routes really do open", async () => {
    const h = await harness("all-on");
    try {
        const info = await h.info();
        assert.equal((info["capabilities"] as { imessage: { extended: boolean } }).imessage.extended, true);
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
            "any;+; photo set",
            "any;+; photo remove",
            "any;+; participant add",
            "any;+; participant remove",
            "any;+; leave",
            "any;+; group delete",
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
            assert.equal(status[label], "200", `${label}: ${JSON.stringify(status)}`);
        }
        assert.ok(h.transport.requests.some(request => NEW_OR_WIDENED_ACTIONS.test(request.action)));
        for (const action of [
            "rename-narrow-group",
            "send-narrow-mention",
            "set-narrow-group-photo",
            "remove-narrow-group-photo",
            "add-narrow-group-participant",
            "remove-narrow-group-participant",
            "leave-narrow-group",
            "delete-narrow-whole-message"
        ]) {
            assert.ok(
                h.transport.requests.some(
                    request => request.action === action && (request.data as { chatGuid: string }).chatGuid === GROUP
                ),
                `${action} reaches the FP-006 build with the any;+; group`
            );
        }
    } finally {
        await h.close();
    }
});

for (const scenario of ["empty-digest-list", "owner-off", "helper-disconnected"] as const) {
    // Two separate checks, so a removed guard shows up in the switches AND in the routes on their own.
    test(`${scenario} alone keeps every FP-006 server-info switch and the gate closed`, async () => {
        const h = await harness(scenario);
        try {
            const info = await h.info();
            assert.equal(
                (info["capabilities"] as { imessage: { extended: boolean } }).imessage.extended,
                false,
                scenario
            );
            for (const feature of IMESSAGE_RESTORED_FEATURES) {
                assert.equal(h.gate.isEnabled(feature), false, `${scenario}: gate ${feature}`);
            }
            assert.equal(h.gate.acceptsAnyGroupPrefix(), false, `${scenario}: any;+;`);
        } finally {
            await h.close();
        }
    });

    test(`${scenario} alone refuses every new acceptance exactly and sends the helper nothing`, async () => {
        const h = await harness(scenario);
        try {
            const status = await exerciseEverything(h);
            // Each refusal is exactly the answer these routes gave before FP-006.
            assert.deepEqual(status, EXPECTED_REFUSALS, `${scenario} routes`);
            assert.deepEqual(h.transport.requests, [], `${scenario}: the helper received nothing at all`);
            assert.deepEqual(h.broad.requests, [], `${scenario}: nothing fell back to a broad command`);
        } finally {
            await h.close();
        }
    });
}

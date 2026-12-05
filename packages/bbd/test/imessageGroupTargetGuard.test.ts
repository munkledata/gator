import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { HELPER_PROTOCOL_VERSION } from "@bluebubbles/protocol";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { SecureBufferedAttachmentStager, UploadConcurrencyGate } from "../src/api/uploadStaging";
import { createConsoleLogger } from "../src/core/logger";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { introspectTable } from "../src/data/imessage/schema";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { buildVCard } from "../src/messaging/vcard";
import { buildVLocation, VLOCATION_FILE_NAME } from "../src/messaging/vlocation";
import { encodeFrame, FrameDecoder } from "../src/private-api/framing";
import {
    checkHelperRequestGroupTarget,
    HELPER_ACTION_CHAT_SCOPE,
    proveIMessageGroupTarget,
    type IMessageGroupTargetReader
} from "../src/private-api/IMessageGroupTargetGuard";
import {
    FramedUdsTransport,
    HELPER_ACTIONS_BY_ROLE,
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError
} from "../src/private-api/PrivateApiTransport";
import { PrivateApiArtifactOwnership } from "../src/private-api/PrivateApiArtifactOwnership";
import type { IMessageRestoredFeatureGate } from "../src/private-api/IMessageRestoredFeatures";
import { HelperIMessageGroupRenameSender } from "../src/private-api/IMessageGroupRenameSender";
import { HelperIMessageGroupPhotoSender } from "../src/private-api/IMessageGroupPhotoSender";
import { HelperIMessageGroupParticipantAdder } from "../src/private-api/IMessageGroupParticipantAdder";
import { HelperIMessageGroupParticipantRemover } from "../src/private-api/IMessageGroupParticipantRemover";
import { HelperIMessageGroupLeaver } from "../src/private-api/IMessageGroupLeaver";
import { HelperIMessageMentionSender } from "../src/private-api/IMessageMentionSender";
import { HelperIMessageRemoteDeleteSender } from "../src/private-api/IMessageRemoteDeleteSender";
import { HelperIMessageTapbackSender } from "../src/private-api/IMessageTapbackSender";
import { HelperIMessagePartReplySender } from "../src/private-api/IMessagePartReplySender";
import { HelperIMessageGroupEditSender } from "../src/private-api/IMessageGroupEditSender";
import { HelperIMessageGroupUnsendSender } from "../src/private-api/IMessageGroupUnsendSender";
import { HelperIMessageGroupEffectSender } from "../src/private-api/IMessageGroupEffectSender";
import { HelperIMessageGroupFormattedSender } from "../src/private-api/IMessageGroupFormattedSender";
import { HelperIMessageGroupReadStateSender } from "../src/private-api/IMessageGroupReadStateSender";
import { HelperIMessageGroupContactSender } from "../src/private-api/IMessageGroupContactSender";
import { HelperIMessageGroupLocationSender } from "../src/private-api/IMessageGroupLocationSender";
import { HelperIMessageAttachmentsSender } from "../src/private-api/IMessageAttachmentsSender";
import { HelperIMessageSubjectSender } from "../src/private-api/IMessageSubjectSender";
import { HelperIMessageGroupNameClearSender } from "../src/private-api/IMessageGroupNameClearSender";
import { IMESSAGE_EFFECT_IDS } from "../src/private-api/IMessageEffectSender";

/**
 * M1: every Private API group command is refused before it reaches the Messages helper unless
 * chat.db proves exactly one iMessage group (style 43, service iMessage) for the alias pair
 * `iMessage;+;X` / `any;+;X`. All chats here are synthetic.
 */

const silent = createConsoleLogger("m1-group-guard", { level: "fatal" });
const canonicalTemporaryRoot = await fs.realpath(os.tmpdir());

const GOOD = "iMessage;+;chat-good";
const ANY_GOOD = "any;+;chat-anygood";
/** An `iMessage;+;` request whose only row is an iMessage group stored as `any;+;`. */
const ALIAS_GOOD = "iMessage;+;chat-anygood";
const SMS_GROUP = "any;+;chat-sms";
const RCS_GROUP = "any;+;chat-rcs";
/** An `iMessage;+;` request whose only row is the SMS group stored as `any;+;`. */
const SMS_VIA_IMESSAGE_ALIAS = "iMessage;+;chat-sms";
/** Both alias rows exist: an iMessage group and an SMS group. */
const AMBIGUOUS = "iMessage;+;chat-dup";
const AMBIGUOUS_ANY = "any;+;chat-dup";
const MISSING = "iMessage;+;chat-missing";
/** A one-to-one chat (style 45) stored under a group-shaped guid. */
const ONE_TO_ONE_STYLE = "any;+;chat-style45";
const DIRECT = "iMessage;-;+15550000001";
const TARGET = "11111111-2222-3333-4444-555555555555";

const BAD_GROUP_TARGETS = [
    SMS_GROUP,
    RCS_GROUP,
    SMS_VIA_IMESSAGE_ALIAS,
    AMBIGUOUS,
    AMBIGUOUS_ANY,
    MISSING,
    ONE_TO_ONE_STYLE
] as const;
const GOOD_GROUP_TARGETS = [GOOD, ANY_GOOD, ALIAS_GOOD] as const;

function chatDb(): { db: Database.Database; reader: ChatReader } {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE NOT NULL, chat_identifier TEXT,
            service_name TEXT, style INTEGER);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER);
        INSERT INTO chat VALUES
            (1, 'iMessage;+;chat-good', 'chat-good', 'iMessage', 43),
            (2, 'any;+;chat-anygood', 'chat-anygood', 'iMessage', 43),
            (3, 'any;+;chat-sms', 'chat-sms', 'SMS', 43),
            (4, 'any;+;chat-rcs', 'chat-rcs', 'RCS', 43),
            (5, 'iMessage;+;chat-dup', 'chat-dup', 'iMessage', 43),
            (6, 'any;+;chat-dup', 'chat-dup', 'SMS', 43),
            (7, 'any;+;chat-style45', 'chat-style45', 'iMessage', 45),
            (8, 'iMessage;-;+15550000001', '+15550000001', 'iMessage', 45),
            (9, 'iMessage;+;chat-mismatch', 'chat-other', 'iMessage', 43);`
    );
    return {
        db,
        reader: new ChatReader(db, { chat: introspectTable(db, "chat"), message: introspectTable(db, "message") })
    };
}

/** Answer each fixed command the way a successful helper would (shape only). */
function successFrame(transactionId: string, action: string, data: Record<string, unknown>): Record<string, unknown> {
    const chatGuid = data["chatGuid"];
    if (action === "edit-narrow-group-message" || action === "unsend-narrow-group-message") {
        return { transactionId, identifier: data["messageGuid"] };
    }
    if (action === "mark-narrow-group-read" || action === "mark-narrow-group-unread") {
        return { transactionId, identifier: chatGuid, chatGuid };
    }
    if (action === "rename-narrow-group") return { transactionId, identifier: chatGuid, displayName: data["newName"] };
    if (action === "send-narrow-mention") return { transactionId, identifier: "new-message-guid" };
    if (action === "set-narrow-group-photo") return { transactionId, identifier: chatGuid, operation: "set" };
    if (action === "remove-narrow-group-photo") return { transactionId, identifier: chatGuid, operation: "remove" };
    if (action === "add-narrow-group-participant" || action === "remove-narrow-group-participant") {
        return {
            transactionId,
            identifier: chatGuid,
            operation: action.startsWith("add") ? "add" : "remove",
            address: data["address"]
        };
    }
    if (action === "leave-narrow-group") return { transactionId, identifier: chatGuid, operation: "leave" };
    // BlueBubblesHelper.m BBHNarrowGroupClearNameSuccessReply: the requested group, nothing else.
    if (action === "clear-narrow-group-name") return { transactionId, identifier: chatGuid };
    if (action === "delete-narrow-whole-message") {
        return { transactionId, identifier: data["messageGuid"], data: { deleted: true } };
    }
    return { transactionId, identifier: "new-message-guid", chatGuid };
}

interface Frame {
    action: string;
    chatGuid: unknown;
}

/** A real Messages socket transport, with the production action list, and a fake helper on it. */
async function connectedTransport(reader: IMessageGroupTargetReader | undefined) {
    const directory = await fs.mkdtemp(path.join(canonicalTemporaryRoot, "m1-"));
    const socketPath = path.join(directory, "pa.sock");
    const transport = new FramedUdsTransport({
        socketPath,
        secret: "m1-secret",
        expectedProcess: "messages",
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: path.join(directory, "receipts"),
            role: "messages",
            socketPath,
            handshakeFilePath: path.join(directory, "receipts", "handshake.json")
        }),
        logger: silent,
        ...(reader === undefined ? {} : { groupTargetReader: reader })
    });
    await transport.start();
    const frames: Frame[] = [];
    const client = await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(socketPath, () => {
            socket.write(
                encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: "m1-secret", process: "messages" })
            );
        });
        const decoder = new FrameDecoder();
        socket.on("data", chunk => {
            for (const value of decoder.push(chunk)) {
                const message = value as Record<string, unknown>;
                if (message["event"] === "handshake-ok") {
                    resolve(socket);
                    continue;
                }
                const action = String(message["action"]);
                const data = (message["data"] ?? {}) as Record<string, unknown>;
                frames.push({ action, chatGuid: data["chatGuid"] });
                socket.write(encodeFrame(successFrame(String(message["transactionId"]), action, data)));
            }
        });
        socket.once("error", reject);
    });
    for (let attempt = 0; attempt < 200 && !transport.isConnected(); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(transport.isConnected(), true, "the fake helper did not authenticate");
    return {
        transport,
        frames,
        directory,
        close: async () => {
            client.destroy();
            await transport.stop().catch(() => undefined);
            await fs.rm(directory, { recursive: true, force: true });
        }
    };
}

async function settle(promise: Promise<unknown>): Promise<unknown> {
    return await promise.then(
        () => undefined,
        (error: unknown) => error
    );
}

const allOn: IMessageRestoredFeatureGate = { acceptsAnyGroupPrefix: () => true, isEnabled: () => true };

// ---------------------------------------------------------------------------------------------
// The shared check
// ---------------------------------------------------------------------------------------------

test("M1 proof: exactly one iMessage group for the alias pair passes; everything else is refused", () => {
    const { db, reader } = chatDb();
    try {
        assert.equal(proveIMessageGroupTarget(reader, GOOD), "allowed", "an iMessage group (style 43 + iMessage)");
        assert.equal(proveIMessageGroupTarget(reader, ANY_GOOD), "allowed", "an iMessage group stored as any;+;");
        assert.equal(proveIMessageGroupTarget(reader, ALIAS_GOOD), "allowed", "alias of an iMessage any;+; group");

        assert.equal(proveIMessageGroupTarget(reader, SMS_GROUP), "refused", "SMS group stored as any;+;");
        assert.equal(proveIMessageGroupTarget(reader, RCS_GROUP), "refused", "RCS group stored as any;+;");
        assert.equal(
            proveIMessageGroupTarget(reader, SMS_VIA_IMESSAGE_ALIAS),
            "refused",
            "an iMessage;+;X request whose only match is an SMS any;+;X"
        );
        assert.equal(proveIMessageGroupTarget(reader, AMBIGUOUS), "refused", "ambiguous: both alias rows exist");
        assert.equal(proveIMessageGroupTarget(reader, AMBIGUOUS_ANY), "refused", "ambiguous, from the any;+; side");
        assert.equal(proveIMessageGroupTarget(reader, MISSING), "refused", "missing chat");
        assert.equal(proveIMessageGroupTarget(reader, ONE_TO_ONE_STYLE), "refused", "a 1:1 chat (style 45)");
        assert.equal(proveIMessageGroupTarget(reader, DIRECT), "refused", "a 1:1 chat guid is never a group");
        assert.equal(proveIMessageGroupTarget(reader, "iMessage;+;chat-mismatch"), "refused", "chat_identifier");
        for (const malformed of ["SMS;+;chat-sms", "RCS;+;chat-rcs", "iMessage;+;", "chat-good", 7, undefined]) {
            assert.equal(proveIMessageGroupTarget(reader, malformed), "refused", `malformed ${String(malformed)}`);
        }

        // A failed read proves nothing: not dispatched, retryable; never "allowed".
        const broken: IMessageGroupTargetReader = {
            getChatByGuid: () => {
                throw new Error("chat.db is busy");
            }
        };
        assert.equal(proveIMessageGroupTarget(broken, GOOD), "unavailable");
        assert.equal(proveIMessageGroupTarget(undefined, GOOD), "unavailable");

        // Group commands are guarded whatever chatGuid they carry; other commands only for a group guid.
        assert.equal(checkHelperRequestGroupTarget(reader, { action: "rename-narrow-group" }), "refused");
        assert.equal(
            checkHelperRequestGroupTarget(reader, { action: "leave-narrow-group", data: { chatGuid: DIRECT } }),
            "refused",
            "a 1:1 chat is refused for group commands"
        );
        assert.equal(
            checkHelperRequestGroupTarget(reader, { action: "send-narrow-tapback", data: { chatGuid: DIRECT } }),
            "not_group_target"
        );
        assert.equal(
            checkHelperRequestGroupTarget(reader, { action: "send-narrow-tapback", data: { chatGuid: SMS_GROUP } }),
            "refused"
        );
        assert.equal(
            checkHelperRequestGroupTarget(reader, {
                action: "send-narrow-plain-message",
                data: { chatGuid: SMS_GROUP }
            }),
            "refused",
            "even a one-to-one-only action is checked when it carries a group guid"
        );
    } finally {
        db.close();
    }
});

// ---------------------------------------------------------------------------------------------
// The walk over every Messages helper action, on the real socket transport
// ---------------------------------------------------------------------------------------------

test("M1 walk: every Messages helper action is classified, and every group frame is guarded on the socket", async () => {
    assert.deepEqual(
        Object.keys(HELPER_ACTION_CHAT_SCOPE).sort(),
        [...HELPER_ACTIONS_BY_ROLE.messages].sort(),
        "a new helper action must be classified in HELPER_ACTION_CHAT_SCOPE"
    );
    const { db, reader } = chatDb();
    const t = await connectedTransport(reader);
    try {
        const expectedFrames: Frame[] = [];
        for (const action of HELPER_ACTIONS_BY_ROLE.messages) {
            for (const chatGuid of BAD_GROUP_TARGETS) {
                const error = await settle(t.transport.send({ action, data: { chatGuid } }));
                assert.ok(error instanceof PrivateApiGroupTargetRefusedError, `${action} must refuse a bad group`);
                assert.equal(error.dispatchState, "not_dispatched");
            }
            if (HELPER_ACTION_CHAT_SCOPE[action] === "group") {
                for (const data of [{ chatGuid: DIRECT }, {}, { chatGuid: 42 }]) {
                    const error = await settle(t.transport.send({ action, data }));
                    assert.ok(error instanceof PrivateApiGroupTargetRefusedError, `${action} needs a group target`);
                }
            } else {
                // Not a group command and not group-shaped: the guard leaves it to its own sender checks.
                await t.transport.send({ action, data: { chatGuid: DIRECT } });
                expectedFrames.push({ action, chatGuid: DIRECT });
            }
            for (const chatGuid of GOOD_GROUP_TARGETS) {
                await t.transport.send({ action, data: { chatGuid } });
                expectedFrames.push({ action, chatGuid });
            }
        }
        assert.deepEqual(t.frames, expectedFrames, "no refused frame ever reached the helper");
        for (const frame of t.frames) {
            const scope = HELPER_ACTION_CHAT_SCOPE[frame.action];
            if (scope === "group") assert.ok((GOOD_GROUP_TARGETS as readonly unknown[]).includes(frame.chatGuid));
        }
    } finally {
        await t.close();
        db.close();
    }
});

test("M1: without chat.db access, or when chat.db cannot be read, no group frame is sent", async () => {
    const broken: IMessageGroupTargetReader = {
        getChatByGuid: () => {
            throw new Error("chat.db is busy");
        }
    };
    for (const reader of [undefined, broken]) {
        const t = await connectedTransport(reader);
        try {
            const error = await settle(t.transport.send({ action: "rename-narrow-group", data: { chatGuid: GOOD } }));
            assert.ok(error instanceof PrivateApiTransportError);
            assert.equal(error instanceof PrivateApiGroupTargetRefusedError, false, "unavailable, not refused");
            assert.equal(error.dispatchState, "not_dispatched");
            await t.transport.send({ action: "check-imessage-availability", data: {} });
            assert.deepEqual(
                t.frames.map(frame => frame.action),
                ["check-imessage-availability"]
            );
        } finally {
            await t.close();
        }
    }
});

// ---------------------------------------------------------------------------------------------
// Every group sender: a typed 4xx and no helper call for a bad target; the real group goes out
// ---------------------------------------------------------------------------------------------

async function stage(root: string, name: string, bytes: Buffer): Promise<string> {
    const directory = path.join(root, `gator-upload-${randomUUID()}`);
    await fs.mkdir(directory, { mode: 0o700 });
    const filePath = path.join(directory, name);
    await fs.writeFile(filePath, bytes, { mode: 0o600 });
    return filePath;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ROSTER = ["+15555550101", "member@example.invalid"];

interface GroupSenderCase {
    name: string;
    actions: string[];
    send(chatGuid: string): Promise<unknown>;
    /** The typed 400 the sender answers, or the not-dispatched refusal its route turns into its own 400. */
    refusal: { type: string } | "route-maps-refusal";
}

function groupSenderCases(transport: FramedUdsTransport, stagingRoot: string, files: Record<string, string>) {
    const anyPrefix = () => true;
    const cases: GroupSenderCase[] = [
        {
            name: "group rename",
            actions: ["rename-narrow-group"],
            send: chatGuid =>
                new HelperIMessageGroupRenameSender(transport, true, anyPrefix).renameGroup({
                    chatGuid,
                    displayName: "Weekend"
                }),
            refusal: { type: "imessage_group_rename_invalid_target" }
        },
        {
            name: "group photo set",
            actions: ["set-narrow-group-photo"],
            send: chatGuid =>
                new HelperIMessageGroupPhotoSender(transport, true, anyPrefix).setGroupPhoto({
                    chatGuid,
                    filePath: "/tmp/gator-icon-01234567-89ab-cdef-0123-456789abcdef/group-icon.png"
                }),
            refusal: { type: "imessage_group_photo_invalid_target" }
        },
        {
            name: "group photo remove",
            actions: ["remove-narrow-group-photo"],
            send: chatGuid =>
                new HelperIMessageGroupPhotoSender(transport, true, anyPrefix).removeGroupPhoto({ chatGuid }),
            refusal: { type: "imessage_group_photo_invalid_target" }
        },
        {
            name: "participant add",
            actions: ["add-narrow-group-participant"],
            send: chatGuid =>
                new HelperIMessageGroupParticipantAdder(transport, true, anyPrefix).addParticipant({
                    chatGuid,
                    address: "new.member@example.invalid",
                    expectedParticipants: ROSTER
                }),
            refusal: { type: "imessage_group_participant_add_invalid_target" }
        },
        {
            name: "participant remove",
            actions: ["remove-narrow-group-participant"],
            send: chatGuid =>
                new HelperIMessageGroupParticipantRemover(transport, true, anyPrefix).removeParticipant({
                    chatGuid,
                    address: "target.member@example.invalid",
                    expectedParticipants: [...ROSTER, "target.member@example.invalid"]
                }),
            refusal: { type: "imessage_group_participant_remove_invalid_target" }
        },
        {
            name: "leave",
            actions: ["leave-narrow-group"],
            send: chatGuid =>
                new HelperIMessageGroupLeaver(transport, true, anyPrefix).leaveGroup({
                    chatGuid,
                    expectedParticipants: ROSTER
                }),
            refusal: { type: "imessage_group_leave_invalid_target" }
        },
        {
            name: "mention",
            actions: ["send-narrow-mention"],
            send: chatGuid =>
                new HelperIMessageMentionSender(transport, true, anyPrefix).sendMention({
                    chatGuid,
                    message: "Hi @Ada",
                    mentions: [{ start: 3, length: 4, address: "ada@example.test" }]
                }),
            refusal: { type: "imessage_mention_invalid_target" }
        },
        {
            name: "group delete",
            actions: ["delete-narrow-whole-message"],
            send: chatGuid =>
                new HelperIMessageRemoteDeleteSender(transport, true, anyPrefix).deleteMessage({
                    chatGuid,
                    messageGuid: TARGET
                }),
            refusal: { type: "imessage_remote_delete_invalid_target" }
        },
        {
            name: "FP-006 group/emoji/part reaction",
            actions: ["send-narrow-tapback"],
            send: chatGuid =>
                new HelperIMessageTapbackSender(transport, allOn).sendTapback({
                    chatGuid,
                    messageGuid: TARGET,
                    partIndex: 1,
                    reactionType: "emoji",
                    emoji: "🎉"
                }),
            refusal: { type: "imessage_restored_send_invalid_target" }
        },
        {
            name: "FP-006 group/part reply",
            actions: ["send-narrow-part-reply"],
            send: chatGuid =>
                new HelperIMessagePartReplySender(transport, allOn).sendPartReply({
                    chatGuid,
                    messageGuid: TARGET,
                    partIndex: 0,
                    text: "reply"
                }),
            refusal: "route-maps-refusal"
        },
        {
            name: "FP-006 group edit",
            actions: ["edit-narrow-group-message"],
            send: chatGuid =>
                new HelperIMessageGroupEditSender(transport, allOn).editMessage({
                    chatGuid,
                    messageGuid: TARGET,
                    partIndex: 0,
                    editedText: "fixed"
                }),
            refusal: { type: "imessage_edit_invalid_target" }
        },
        {
            name: "FP-006 group unsend",
            actions: ["unsend-narrow-group-message"],
            send: chatGuid =>
                new HelperIMessageGroupUnsendSender(transport, allOn).unsendMessage({
                    chatGuid,
                    messageGuid: TARGET,
                    partIndex: 0
                }),
            refusal: { type: "imessage_unsend_invalid_target" }
        },
        {
            name: "group formatted message",
            actions: ["send-narrow-group-formatted-message"],
            send: chatGuid =>
                new HelperIMessageGroupFormattedSender(transport, allOn).sendFormatted({
                    chatGuid,
                    message: "hello there",
                    textFormatting: [{ start: 0, length: 5, styles: ["bold"] }]
                }),
            refusal: { type: "imessage_formatted_message_invalid_target" }
        },
        {
            name: "FP-006 group effect",
            actions: ["send-narrow-group-effect"],
            send: chatGuid =>
                new HelperIMessageGroupEffectSender(transport, allOn).sendEffect({
                    chatGuid,
                    message: "yay",
                    effectId: IMESSAGE_EFFECT_IDS[0]
                }),
            refusal: { type: "imessage_effect_invalid_target" }
        },
        {
            name: "FP-006 group mark read",
            actions: ["mark-narrow-group-read"],
            send: chatGuid => new HelperIMessageGroupReadStateSender(transport, allOn).setReadState(chatGuid, true),
            refusal: { type: "imessage_read_state_invalid_target" }
        },
        {
            name: "FP-006 group mark unread",
            actions: ["mark-narrow-group-unread"],
            send: chatGuid => new HelperIMessageGroupReadStateSender(transport, allOn).setReadState(chatGuid, false),
            refusal: { type: "imessage_read_state_invalid_target" }
        },
        {
            name: "FP-006 group contact",
            actions: ["send-narrow-group-contact"],
            send: chatGuid =>
                new HelperIMessageGroupContactSender(transport, stagingRoot, allOn).sendContact({
                    chatGuid,
                    filePath: files["vcard"]!
                }),
            refusal: "route-maps-refusal"
        },
        {
            name: "FP-006 group location",
            actions: ["send-narrow-group-location"],
            send: chatGuid =>
                new HelperIMessageGroupLocationSender(transport, stagingRoot, allOn).sendLocation({
                    chatGuid,
                    filePath: files["location"]!
                }),
            refusal: "route-maps-refusal"
        },
        {
            name: "FP-006 narrow attachments",
            actions: ["send-narrow-attachments"],
            send: chatGuid =>
                new HelperIMessageAttachmentsSender(transport, stagingRoot, allOn).sendAttachments({
                    chatGuid,
                    filePaths: [files["png"]!],
                    message: "look"
                }),
            refusal: { type: "imessage_restored_send_invalid_target" }
        },
        {
            name: "FP-006 subject line",
            actions: ["send-narrow-subject-message"],
            send: chatGuid =>
                new HelperIMessageSubjectSender(transport, allOn).sendSubjectMessage({
                    chatGuid,
                    subject: "Plans",
                    message: "Dinner?"
                }),
            refusal: { type: "imessage_restored_send_invalid_target" }
        },
        {
            name: "FP-006 group name removal",
            actions: ["clear-narrow-group-name"],
            send: chatGuid => new HelperIMessageGroupNameClearSender(transport, allOn).clearGroupName({ chatGuid }),
            refusal: { type: "imessage_group_name_clear_invalid_target" }
        }
    ];
    return cases;
}

test("M1 senders: every group sender refuses SMS, RCS, aliased, ambiguous, missing and 1:1 targets with no helper call", async () => {
    const { db, reader } = chatDb();
    const t = await connectedTransport(reader);
    const stagingRoot = await fs.realpath(await fs.mkdtemp(path.join(canonicalTemporaryRoot, "m1-stage-")));
    try {
        const files = {
            vcard: await stage(
                stagingRoot,
                "Ada.vcf",
                Buffer.from(buildVCard({ name: "Ada Lovelace", phones: ["+15551234567"] } as never), "utf8")
            ),
            location: await stage(
                stagingRoot,
                VLOCATION_FILE_NAME,
                Buffer.from(buildVLocation(37.7749, -122.4194), "utf8")
            ),
            png: await stage(stagingRoot, "a.png", PNG)
        };
        const cases = groupSenderCases(t.transport, stagingRoot, files);

        // The walk: these cases cover every action that can address a group, and nothing else.
        const groupCapable = Object.entries(HELPER_ACTION_CHAT_SCOPE)
            .filter(([, scope]) => scope === "group" || scope === "group-or-direct")
            .map(([action]) => action)
            .sort();
        assert.deepEqual(cases.flatMap(entry => entry.actions).sort(), groupCapable);

        for (const entry of cases) {
            for (const chatGuid of BAD_GROUP_TARGETS) {
                const error = await settle(entry.send(chatGuid));
                if (entry.refusal === "route-maps-refusal") {
                    assert.ok(
                        error instanceof PrivateApiGroupTargetRefusedError,
                        `${entry.name} ${chatGuid}: ${String(error)}`
                    );
                    assert.equal(error.dispatchState, "not_dispatched");
                } else {
                    assert.ok(error instanceof Error, `${entry.name} ${chatGuid} must be refused`);
                    const typed = error as Error & { status?: unknown; type?: unknown; retryable?: unknown };
                    assert.equal(typed.status, 400, `${entry.name} ${chatGuid}: ${typed.type}`);
                    assert.equal(typed.type, entry.refusal.type, `${entry.name} ${chatGuid}`);
                    assert.equal(typed.retryable, false);
                }
            }
        }
        assert.equal(t.frames.length, 0, "no refused group command reached the helper");

        // The real iMessage group (also stored as any;+;, and by its alias) still goes out, once each.
        for (const entry of cases) {
            for (const chatGuid of GOOD_GROUP_TARGETS) {
                const before: number = t.frames.length;
                assert.equal(await settle(entry.send(chatGuid)), undefined, `${entry.name} ${chatGuid} must send`);
                assert.equal(t.frames.length, before + 1);
                assert.equal(t.frames.at(-1)!.chatGuid, chatGuid);
                assert.ok(entry.actions.includes(t.frames.at(-1)!.action));
            }
        }
    } finally {
        await t.close();
        await fs.rm(stagingRoot, { recursive: true, force: true });
        db.close();
    }
});

// ---------------------------------------------------------------------------------------------
// The routes: the target passes the route's exact-guid check, but its alias twin is an SMS group
// ---------------------------------------------------------------------------------------------

test("M1 routes: a group whose alias twin is SMS answers each route's typed 400 and sends nothing", async () => {
    const { db, reader } = chatDb();
    const t = await connectedTransport(reader);
    const stagingRoot = await fs.realpath(await fs.mkdtemp(path.join(canonicalTemporaryRoot, "m1-route-")));
    try {
        const restored = {
            gate: allOn,
            partReply: new HelperIMessagePartReplySender(t.transport, allOn),
            groupContact: new HelperIMessageGroupContactSender(t.transport, stagingRoot, allOn),
            groupLocation: new HelperIMessageGroupLocationSender(t.transport, stagingRoot, allOn)
        };
        const sender = new MessageSender(
            t.transport,
            new AppleScriptFallback({ run: async () => "" } as never, silent),
            silent,
            new SecureBufferedAttachmentStager(stagingRoot, new UploadConcurrencyGate()),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            restored
        );
        const idempotency = new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(path.join(stagingRoot, "ledger.sqlite"))
        });
        const chatReader = {
            getChatByGuid: (guid: string) => reader.getChatByGuid(guid),
            hasMessageInChat: () => true,
            getParticipants: () => new Map<number, Record<string, unknown>[]>()
        };
        const operations = buildActionOperations({
            sender,
            chatReader,
            idempotency,
            imessageGroupRename: new HelperIMessageGroupRenameSender(t.transport, true, () => true)
        } as unknown as Parameters<typeof buildActionOperations>[0]);
        const run = (name: string, input: Record<string, unknown>) =>
            executeOperation(
                operations.find(operation => operation.name === name)!,
                { input, credential: "pw" },
                { logger: silent },
                { password: "pw" }
            );
        // The route's own exact check passes: iMessage;+;chat-dup is an iMessage group. Only M1 sees
        // that any;+;chat-dup (an SMS group) is the same alias, so the helper could act on either.
        assert.equal(reader.getChatByGuid(AMBIGUOUS)?.["service_name"], "iMessage");

        const answers = {
            reply: await run("send-message", {
                chatGuid: AMBIGUOUS,
                text: "ok",
                selectedMessageGuid: TARGET,
                partIndex: 0,
                tempGuid: "m1-reply"
            }),
            contact: await run("send-contact", {
                chatGuid: AMBIGUOUS,
                firstName: "Ada",
                phones: [{ number: "+15551234567" }],
                tempGuid: "m1-contact"
            }),
            location: await run("send-location", {
                chatGuid: AMBIGUOUS,
                latitude: 1,
                longitude: 2,
                tempGuid: "m1-location"
            }),
            rename: await run("rename-imessage-group", { guid: AMBIGUOUS, displayName: "Weekend", tempGuid: "m1-n" })
        };
        const summary = Object.fromEntries(
            Object.entries(answers).map(([name, answer]) => [
                name,
                { status: answer.status, type: (answer as { error?: { type?: string } }).error?.type }
            ])
        );
        assert.deepEqual(summary, {
            reply: { status: 400, type: "imessage_reply_invalid_target" },
            contact: { status: 400, type: "imessage_contact_invalid_target" },
            location: { status: 400, type: "imessage_location_invalid_target" },
            rename: { status: 400, type: "imessage_group_rename_invalid_target" }
        });
        assert.equal(t.frames.length, 0, "nothing reached the helper");

        // The same routes still send to the real iMessage group.
        const sent = await run("send-message", {
            chatGuid: GOOD,
            text: "ok",
            selectedMessageGuid: TARGET,
            partIndex: 0,
            tempGuid: "m1-reply-good"
        });
        assert.equal(sent.status, 200, JSON.stringify(sent));
        assert.deepEqual(t.frames, [{ action: "send-narrow-part-reply", chatGuid: GOOD }]);
        idempotency.close();
    } finally {
        await t.close();
        await fs.rm(stagingRoot, { recursive: true, force: true });
        db.close();
    }
});

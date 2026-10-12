import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import type { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender } from "../src/messaging/MessageSender";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";

// Each operation below reads its chat from chat.db before it calls its helper. It goes on only
// when the row is exactly the chat the request names: the same guid (letter case included),
// service "iMessage", and the right style as a number. actionOperations.ts makes that check with
// isExactIMessageChat (src/data/imessage/exactIMessageChat.ts), at 13 places that each keep their
// own errors and order of checks. This table pins what the 15 operations answer when that check
// fails or chat.db cannot be read (typing's chat.db case is left out; see TYPING).

const logger = createConsoleLogger("exact-chat-preflight-test", { level: "fatal" });

// chat.style values in Apple's chat.db. Written out here, so this test does not share a constant
// with the code it checks.
const GROUP = 43;
const ONE_TO_ONE = 45;

const ONE_TO_ONE_CHAT = "iMessage;-;person@example.com";
const GROUP_CHAT = "iMessage;+;chat-example";
const MESSAGE_GUID = "target-message-guid";
const CHAT_ROWID = 7;

/** The answer a client receives when the action refuses: the status, its label and the error block. */
interface Answer {
    status: number;
    message: string;
    error: { type: string; message: string; retryable: boolean };
}

const invalidTarget = (type: string, message: string): Answer => ({
    status: 400,
    message: "Bad Request",
    error: { type, message, retryable: false }
});

const unavailable = (type: string, message: string): Answer => ({
    status: 503,
    message: "Service Unavailable",
    error: { type, message, retryable: true }
});

interface ExactChatRow {
    operation: string;
    /** A valid request. One that carries a tempGuid gets a new one per case, so no earlier answer replays. */
    input: (tempGuid: string) => Record<string, unknown>;
    /** The chat the request names. chat.db must be asked for exactly this guid. */
    chatGuid: string;
    /** The styles the operation accepts. The success check runs once with each. */
    rightStyles: readonly number[];
    wrongStyle: number;
    /** The fake helper that runs once when the chat row is exactly right. */
    helper: string;
    /** The answer when the chat row is not exactly right. */
    invalidTarget: Answer;
    /** The answer when chat.db cannot be read. Only the typing rows leave it out (see TYPING). */
    chatDbFailure?: Answer;
}

// Typing reads chat.db without catching a failed read, unlike the other operations here (which use
// readChatRowOrThrow or their own try/catch), so today a failed read becomes a generic 500
// internal_error that is logged as an error. That is a known gap with its own planned fix, so the
// typing rows leave the chat.db case out instead of locking the 500 in.
const TYPING = {
    input: () => ({ guid: ONE_TO_ONE_CHAT }),
    chatGuid: ONE_TO_ONE_CHAT,
    rightStyles: [ONE_TO_ONE],
    wrongStyle: GROUP,
    helper: "typing helper",
    invalidTarget: invalidTarget(
        "imessage_typing_invalid_target",
        "The iMessage typing target is invalid or unavailable"
    )
};

const READ_STATE = {
    input: () => ({ guid: ONE_TO_ONE_CHAT }),
    chatGuid: ONE_TO_ONE_CHAT,
    rightStyles: [ONE_TO_ONE],
    wrongStyle: GROUP,
    helper: "read-state helper",
    invalidTarget: invalidTarget(
        "imessage_read_state_invalid_target",
        "The iMessage read-state target is invalid or unavailable"
    ),
    chatDbFailure: unavailable("imessage_read_state_unavailable", "iMessage read state is temporarily unavailable")
};

const ROWS: ExactChatRow[] = [
    { operation: "start-typing", ...TYPING },
    { operation: "stop-typing", ...TYPING },
    { operation: "mark-chat-read", ...READ_STATE },
    { operation: "mark-chat-unread", ...READ_STATE },
    {
        operation: "send-message",
        input: tempGuid => ({
            chatGuid: ONE_TO_ONE_CHAT,
            text: "A reply",
            selectedMessageGuid: MESSAGE_GUID,
            partIndex: 0,
            tempGuid
        }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "reply helper",
        invalidTarget: invalidTarget(
            "imessage_reply_invalid_target",
            "The iMessage reply target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_reply_unavailable", "iMessage replies are temporarily unavailable")
    },
    {
        operation: "send-contact",
        input: tempGuid => ({ chatGuid: ONE_TO_ONE_CHAT, firstName: "Example", tempGuid }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "contact helper",
        invalidTarget: invalidTarget(
            "imessage_contact_invalid_target",
            "The iMessage contact target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_contact_unavailable", "iMessage contact cards are temporarily unavailable")
    },
    {
        operation: "send-location",
        input: tempGuid => ({ chatGuid: ONE_TO_ONE_CHAT, latitude: 37.7749, longitude: -122.4194, tempGuid }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "location helper",
        invalidTarget: invalidTarget(
            "imessage_location_invalid_target",
            "The iMessage location target is invalid or unavailable"
        ),
        chatDbFailure: unavailable(
            "imessage_location_unavailable",
            "iMessage location sharing is temporarily unavailable"
        )
    },
    {
        operation: "send-imessage-effect",
        input: tempGuid => ({
            chatGuid: ONE_TO_ONE_CHAT,
            message: "Hello",
            effectId: "com.apple.MobileSMS.expressivesend.impact",
            tempGuid
        }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "effect helper",
        invalidTarget: invalidTarget(
            "imessage_effect_invalid_target",
            "The iMessage effect target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_effect_unavailable", "iMessage effects are temporarily unavailable")
    },
    {
        operation: "send-imessage-mention",
        input: tempGuid => ({
            chatGuid: GROUP_CHAT,
            message: "Hi @Ada",
            mentions: [{ start: 3, length: 4, address: "ada@example.com" }],
            tempGuid
        }),
        chatGuid: GROUP_CHAT,
        rightStyles: [GROUP],
        wrongStyle: ONE_TO_ONE,
        helper: "mention helper",
        invalidTarget: invalidTarget(
            "imessage_mention_invalid_target",
            "The iMessage mention target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_mention_unavailable", "iMessage mentions are temporarily unavailable")
    },
    {
        operation: "send-imessage-formatted-message",
        input: tempGuid => ({
            chatGuid: ONE_TO_ONE_CHAT,
            message: "Hello there",
            textFormatting: [{ start: 0, length: 5, styles: ["bold"] }],
            tempGuid
        }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "formatted helper",
        invalidTarget: invalidTarget(
            "imessage_formatted_message_invalid_target",
            "The formatted iMessage target is invalid or unavailable"
        ),
        chatDbFailure: unavailable(
            "imessage_formatted_message_unavailable",
            "Formatted iMessages are temporarily unavailable"
        )
    },
    {
        operation: "send-imessage-text",
        input: tempGuid => ({ chatGuid: ONE_TO_ONE_CHAT, message: "Hello", tempGuid }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "plain text helper",
        invalidTarget: invalidTarget(
            "imessage_plain_text_invalid_target",
            "The plain iMessage target is invalid or unavailable"
        ),
        chatDbFailure: unavailable(
            "imessage_plain_text_unavailable",
            "Plain iMessage sending is temporarily unavailable"
        )
    },
    {
        operation: "edit-message",
        input: () => ({ guid: MESSAGE_GUID, chatGuid: ONE_TO_ONE_CHAT, editedText: "Edited text" }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "edit helper",
        invalidTarget: invalidTarget(
            "imessage_edit_invalid_target",
            "The iMessage edit target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_edit_unavailable", "iMessage editing is temporarily unavailable")
    },
    {
        operation: "unsend-message",
        input: () => ({ guid: MESSAGE_GUID, chatGuid: ONE_TO_ONE_CHAT }),
        chatGuid: ONE_TO_ONE_CHAT,
        rightStyles: [ONE_TO_ONE],
        wrongStyle: GROUP,
        helper: "unsend helper",
        invalidTarget: invalidTarget(
            "imessage_unsend_invalid_target",
            "The iMessage unsend target is invalid or unavailable"
        ),
        chatDbFailure: unavailable("imessage_unsend_unavailable", "iMessage unsend is temporarily unavailable")
    },
    {
        operation: "remote-delete-message",
        input: () => ({ guid: MESSAGE_GUID, chatGuid: ONE_TO_ONE_CHAT }),
        chatGuid: ONE_TO_ONE_CHAT,
        // Remote delete accepts one-to-one chats and groups, so the wrong style here is a third value.
        // The style-43 check keeps the one-to-one guid on purpose: today's check accepts style 43 or
        // 45 without comparing it with the guid's shape (;-; or ;+;). A real group guid is covered by
        // the "group" case in imessageRemoteDeleteAction.test.ts.
        rightStyles: [ONE_TO_ONE, GROUP],
        wrongStyle: 44,
        helper: "remote delete helper",
        invalidTarget: invalidTarget(
            "imessage_remote_delete_invalid_target",
            "The iMessage remote-delete target is invalid or unavailable"
        ),
        chatDbFailure: unavailable(
            "imessage_remote_delete_unavailable",
            "iMessage remote deletion is temporarily unavailable"
        )
    },
    {
        operation: "rename-imessage-group",
        input: tempGuid => ({ guid: GROUP_CHAT, displayName: "New name", tempGuid }),
        chatGuid: GROUP_CHAT,
        rightStyles: [GROUP],
        wrongStyle: ONE_TO_ONE,
        helper: "group rename helper",
        invalidTarget: invalidTarget(
            "imessage_group_rename_invalid_target",
            "The iMessage group rename target is invalid or unavailable"
        ),
        chatDbFailure: unavailable(
            "imessage_group_rename_unavailable",
            "iMessage group rename is temporarily unavailable"
        )
    }
];

/** The chat.db row that matches a row's request exactly. Five failure kinds below change one field. */
function exactChat(row: ExactChatRow, changes: Record<string, unknown> = {}): Record<string, unknown> {
    return { ROWID: CHAT_ROWID, guid: row.chatGuid, service_name: "iMessage", style: row.rightStyles[0], ...changes };
}

interface FailureKind {
    name: string;
    /** What the fake chat.db returns (or throws) for the requested chat. */
    readChat: (row: ExactChatRow) => Record<string, unknown> | undefined;
    expected: (row: ExactChatRow) => Answer | undefined;
}

const FAILURE_KINDS: FailureKind[] = [
    {
        name: "chat.db cannot be read",
        readChat: () => {
            throw new Error("database is locked");
        },
        expected: row => row.chatDbFailure
    },
    {
        name: "the chat is unknown",
        readChat: () => undefined,
        expected: row => row.invalidTarget
    },
    {
        name: "the chat is an SMS chat",
        readChat: row => exactChat(row, { service_name: "SMS" }),
        expected: row => row.invalidTarget
    },
    {
        name: "the chat has the wrong style",
        readChat: row => exactChat(row, { style: row.wrongStyle }),
        expected: row => row.invalidTarget
    },
    {
        name: "the chat guid differs only in letter case",
        readChat: row => exactChat(row, { guid: row.chatGuid.toUpperCase() }),
        expected: row => row.invalidTarget
    },
    // The style must be the number itself. Number() turns these two into the right number, so a
    // check that converted the style with Number() would accept them.
    {
        name: "the chat style is the right number written as text",
        readChat: row => exactChat(row, { style: String(row.rightStyles[0]) }),
        expected: row => row.invalidTarget
    },
    {
        name: "the chat style is the right number as a bigint",
        readChat: row => exactChat(row, { style: BigInt(row.rightStyles[0]!) }),
        expected: row => row.invalidTarget
    }
];

/**
 * A send ledger on disk in a temporary folder. Every row with a tempGuid needs a ledger, and
 * mention, formatted and plain-text sends refuse one that lives only in memory.
 */
function sendLedger(t: TestContext): IdempotencyCache<unknown> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-exact-chat-"));
    const ledger = composeSendIdempotency({ directory, ttlMs: 60_000 });
    t.after(() => {
        ledger.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return ledger.send;
}

/**
 * Build the action operations with the narrow helper of every operation in the table connected,
 * send one request, and record which helpers ran and which guids getChatByGuid (the chat-row
 * lookup in chat.db) was asked for. The broad helper (disconnected) and AppleScript are recorded
 * too. The message checks below are not recorded.
 */
async function sendOnce(
    row: ExactChatRow,
    ledger: IdempotencyCache<unknown>,
    tempGuid: string,
    readChat: () => Record<string, unknown> | undefined
) {
    const calls: string[] = [];
    const chatReads: string[] = [];
    /** A fake helper call that records its name and returns `result`. */
    const helperCall =
        <T>(name: string, result: T) =>
        async (): Promise<T> => {
            calls.push(name);
            return result;
        };

    const sender = new MessageSender(
        {
            send: helperCall("broad helper", {}),
            isConnected: () => false,
            onEvent: () => {},
            stop: async () => {}
        },
        new AppleScriptFallback({ run: helperCall("AppleScript", "") }, logger),
        logger,
        new FakeAttachmentStager(),
        undefined, // new chat
        undefined, // attachments
        undefined, // reactions
        undefined, // voice messages
        { isConnected: () => true, sendContact: helperCall("contact helper", { identifier: "new-contact-guid" }) },
        { isConnected: () => true, sendReply: helperCall("reply helper", { identifier: "new-reply-guid" }) },
        { isConnected: () => true, sendLocation: helperCall("location helper", { identifier: "new-location-guid" }) }
    );
    const operations = buildActionOperations({
        sender,
        idempotency: ledger,
        imessageTyping: { isConnected: () => true, setTyping: helperCall("typing helper", undefined) },
        imessageReadState: { isConnected: () => true, setReadState: helperCall("read-state helper", undefined) },
        imessageEffect: {
            isConnected: () => true,
            sendEffect: helperCall("effect helper", { guid: "new-effect-guid" })
        },
        imessageMention: {
            isConnected: () => true,
            sendMention: helperCall("mention helper", { guid: "new-mention-guid" })
        },
        imessageFormatted: {
            isConnected: () => true,
            sendFormatted: helperCall("formatted helper", { guid: "new-formatted-guid" })
        },
        imessageText: {
            isConnected: () => true,
            // The plain-text route accepts only a native UUID as its acknowledgement.
            sendText: helperCall("plain text helper", { guid: "12345678-1234-4234-8234-123456789abc" })
        },
        imessageEdit: { isConnected: () => true, editMessage: helperCall("edit helper", { guid: MESSAGE_GUID }) },
        imessageUnsend: { isConnected: () => true, unsendMessage: helperCall("unsend helper", { guid: MESSAGE_GUID }) },
        imessageRemoteDelete: {
            isConnected: () => true,
            deleteMessage: helperCall("remote delete helper", { guid: MESSAGE_GUID })
        },
        imessageGroupRename: {
            isConnected: () => true,
            renameGroup: helperCall("group rename helper", { guid: GROUP_CHAT, displayName: "New name" })
        },
        chatReader: {
            getChatByGuid: guid => {
                chatReads.push(guid);
                return readChat();
            },
            // Of the operations here, only mention reads participants: two iMessage members, one mentioned.
            getParticipants: () =>
                new Map([
                    [
                        CHAT_ROWID,
                        [
                            { id: "ada@example.com", service: "iMessage" },
                            { id: "bob@example.com", service: "iMessage" }
                        ]
                    ]
                ]),
            // The message checks always pass, so they never cause a refusal here.
            hasMessageInChat: () => true,
            isMessageEligibleForEdit: () => true,
            isMessageEligibleForUnsend: () => true
        }
    });
    const operation = operations.find(candidate => candidate.name === row.operation);
    assert.ok(operation, `${row.operation} is registered`);
    const response = await executeOperation(
        operation,
        { input: row.input(tempGuid), credential: "pw" },
        { logger },
        { password: "pw" }
    );
    return { response, calls, chatReads };
}

for (const row of ROWS) {
    test(`${row.operation} (${row.helper}) refuses anything but the exact chat before its helper runs`, async t => {
        const ledger = sendLedger(t);

        // The valid request reaches its helper when the chat row is exactly right. So in the
        // cases below, what chat.db answers is the only thing that changes.
        for (const style of row.rightStyles) {
            await t.test(`the exact chat with style ${style} reaches the helper`, async () => {
                const sent = await sendOnce(row, ledger, `exact-style-${style}`, () => exactChat(row, { style }));
                assert.equal(sent.response.status, 200, JSON.stringify(sent.response.error));
                assert.deepEqual(sent.calls, [row.helper]);
                assert.deepEqual(sent.chatReads, [row.chatGuid]);
            });
        }

        for (const kind of FAILURE_KINDS) {
            const expected = kind.expected(row);
            if (expected === undefined) continue; // Typing's chat.db case; see TYPING.
            await t.test(kind.name, async () => {
                const sent = await sendOnce(row, ledger, kind.name, () => kind.readChat(row));
                assert.deepEqual(sent.response, expected);
                assert.deepEqual(sent.calls, [], "no helper runs");
                assert.deepEqual(sent.chatReads, [row.chatGuid], "chat.db is asked for the requested chat");
            });
        }
    });
}

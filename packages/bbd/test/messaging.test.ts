import { test } from "node:test";
import assert from "node:assert/strict";
import {
    MessageDispatchError,
    MessageNotDispatchedError,
    MessageSender,
    messageDispatchMayHaveOccurred
} from "../src/messaging/MessageSender";
import { OsascriptError, classifyOsascriptFailure } from "../src/messaging/OsascriptRunner";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { normalizeThreadOriginatorPart, serializeMessage } from "../src/serialize/messageSerializer";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { HelperIMessageNewChatCreator } from "../src/private-api/IMessageNewChatCreator";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";

const silent = createConsoleLogger("t", { level: "fatal" });
const MESSAGE_SENDER_PRIVATE_CANARIES = [
    "PRIVATE-recipient-+15551234567",
    "PRIVATE-message-body-never-log",
    "PRIVATE-message-guid-never-log",
    "PRIVATE-attachment-name-never-log.jpg",
    "/Users/private/Library/Messages/Attachments/PRIVATE-attachment-never-log.jpg",
    "https://private:credential@example.test/message?token=PRIVATE-token-never-log",
    "Bearer PRIVATE-credential-never-log",
    "helper output contains PRIVATE-prose-never-log"
] as const;

interface MessageSenderLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface MessageSenderLogCapture {
    logger: Logger;
    entries: MessageSenderLogEntry[];
    childBindings: Record<string, unknown>[];
}

function makeMessageSenderLogCapture(): MessageSenderLogCapture {
    const entries: MessageSenderLogEntry[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
        };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child(bindings) {
            childBindings.push({ ...bindings });
            return logger;
        }
    };
    return { logger, entries, childBindings };
}

function privateCleanupError(code: "EACCES" | "EIO" | "ENOSPC"): Error {
    return Object.assign(new Error(MESSAGE_SENDER_PRIVATE_CANARIES.join(" | ")), { code, errno: 5 });
}

function assertReviewedMessageSenderLogs(
    capture: MessageSenderLogCapture,
    expected: ReadonlyArray<{ level: LogLevel; message: string }>
): void {
    assert.deepEqual(capture.childBindings, [{ component: "MessageSender" }]);
    assert.deepEqual(
        capture.entries,
        expected.map(entry => ({ ...entry, args: [] }))
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string");
        assert.equal(entry.message.includes("\n"), false, "reviewed logs stay on one line");
        assert.deepEqual(entry.args, [], "each Logger call receives exactly one string");
        for (const canary of MESSAGE_SENDER_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into log: ${canary}`);
        }
    }
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    response: TransportResponse = { identifier: "GUID-1" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class FakeRunner implements AppleScriptRunner {
    calls: { script: string; args: readonly string[] }[] = [];
    async run(script: string, args: readonly string[]): Promise<string> {
        this.calls.push({ script, args });
        return "";
    }
}

test("sendText via the Private API returns the GUID ack", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const res = await sender.sendText({ chatGuid: "c", text: "hi" });
    assert.equal(res.viaPrivateApi, true);
    assert.equal(res.guid, "GUID-1");
    assert.equal(t.lastRequest?.action, "send-message");
});

test("sendText helper fallback logs only a fixed method and reason", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const runner = new FakeRunner();
    const capture = makeMessageSenderLogCapture();
    const sender = new MessageSender(t, new AppleScriptFallback(runner, silent), capture.logger);
    const res = await sender.sendText({
        chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
        text: MESSAGE_SENDER_PRIVATE_CANARIES[1]
    });
    assert.equal(res.viaPrivateApi, false);
    assert.deepEqual(runner.calls[0]!.args, [MESSAGE_SENDER_PRIVATE_CANARIES[0], MESSAGE_SENDER_PRIVATE_CANARIES[1]]);
    assertReviewedMessageSenderLogs(capture, [
        {
            level: "debug",
            message: "message-sender: fallback selected; method=apple-script; reason=helper-unavailable"
        }
    ]);
});

test('sendText method:"apple-script" logs only the fixed explicit-selection reason', async () => {
    const t = new FakeTransport(); // connected = true
    const runner = new FakeRunner();
    const capture = makeMessageSenderLogCapture();
    const sender = new MessageSender(t, new AppleScriptFallback(runner, silent), capture.logger);
    const res = await sender.sendText({
        chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
        text: MESSAGE_SENDER_PRIVATE_CANARIES[1],
        method: "apple-script"
    });
    // Forced AppleScript: plain text via the runner, no Private-API call, no GUID ack.
    assert.equal(res.viaPrivateApi, false);
    assert.equal(t.lastRequest, undefined, "the Private API must not be called when apple-script is forced");
    assert.deepEqual(runner.calls[0]!.args, [MESSAGE_SENDER_PRIVATE_CANARIES[0], MESSAGE_SENDER_PRIVATE_CANARIES[1]]);
    assertReviewedMessageSenderLogs(capture, [
        {
            level: "debug",
            message: "message-sender: fallback selected; method=apple-script; reason=explicit"
        }
    ]);
});

test('sendText method:"private-api" errors when the helper is not connected (no silent downgrade)', async () => {
    const t = new FakeTransport();
    t.connected = false;
    const runner = new FakeRunner();
    const sender = new MessageSender(t, new AppleScriptFallback(runner, silent), silent);
    await assert.rejects(
        () => sender.sendText({ chatGuid: "c", text: "hi", method: "private-api" }),
        /requires the Private API/
    );
    assert.equal(runner.calls.length, 0, "must not fall back to AppleScript when private-api is forced");
});

test('sendText method:"private-api" uses the Private API when connected', async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const res = await sender.sendText({ chatGuid: "c", text: "hi", method: "private-api" });
    assert.equal(res.viaPrivateApi, true);
    assert.equal(t.lastRequest?.action, "send-message");
});

test("createChat sends create-chat with addresses + message and returns the new chat guid", async () => {
    const t = new FakeTransport();
    t.response = { data: { chatGuid: "iMessage;-;+15551234567" } };
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const res = await sender.createChat({ addresses: ["+15551234567"], message: "hey", service: "iMessage" });
    assert.equal(res.guid, "iMessage;-;+15551234567");
    assert.equal(t.lastRequest?.action, "create-chat");
    assert.deepEqual(t.lastRequest?.data, {
        addresses: ["+15551234567"],
        service: "iMessage",
        message: "hey"
    });
});

test("createChat throws when the helper returns no chat guid, and requires the Private API", async () => {
    const t = new FakeTransport();
    t.response = { data: {} };
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await assert.rejects(() => sender.createChat({ addresses: ["x@y.com"], message: "hi" }), /no chat guid/);
    t.connected = false;
    await assert.rejects(
        () => sender.createChat({ addresses: ["x@y.com"], message: "hi" }),
        /temporarily unavailable/
    );
});

test("narrow new-chat creator preserves iMessage acknowledgements and accepts only matching any acknowledgements", async () => {
    const closedMutations = new FakeTransport();
    closedMutations.connected = false;
    const creatorTransport = new FakeTransport();
    const runner = new FakeRunner();
    const sender = new MessageSender(
        closedMutations,
        new AppleScriptFallback(runner, silent),
        silent,
        undefined,
        new HelperIMessageNewChatCreator(creatorTransport)
    );
    const input = {
        addresses: ["+15551234567"],
        service: "iMessage",
        message: "hello",
        tempGuid: "narrow-create"
    };

    for (const guid of ["iMessage;-;+15551234567", "iMessage;-;+15557654321", "any;-;+15551234567"]) {
        creatorTransport.response = { data: { chatGuid: guid } };
        assert.deepEqual(await sender.createChat(input), { guid });
    }
    for (const guid of [
        "any;-;+15557654321",
        "iMessage;-;",
        "SMS;-;+15551234567",
        "RCS;-;+15551234567",
        "iMessage;+;group-id",
        "any;+;group-id",
        `iMessage;-;${"x".repeat(4096)}`
    ]) {
        creatorTransport.response = { data: { chatGuid: guid } };
        await assert.rejects(sender.createChat(input), /no chat guid/, guid);
    }
    assert.equal(creatorTransport.lastRequest?.action, "create-chat");
    assert.equal(closedMutations.lastRequest, undefined);

    const plain = await sender.sendText({ chatGuid: "iMessage;-;+15551234567", text: "existing chat" });
    assert.deepEqual(plain, { viaPrivateApi: false });
    assert.equal(runner.calls.length, 1);
    assert.equal(creatorTransport.lastRequest?.action, "create-chat", "existing-chat send never used the helper");
});

test("sendText forwards fidelity fields (effect, reply, ddScan) and omits undefined", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await sender.sendText({
        chatGuid: "c",
        text: "hi",
        effectId: "com.apple.MobileSMS.expressivesend.impact",
        selectedMessageGuid: "reply-to-guid",
        ddScan: true,
        tempGuid: "temp-1"
    });
    const data = t.lastRequest?.data as Record<string, unknown>;
    assert.equal(data.effectId, "com.apple.MobileSMS.expressivesend.impact");
    assert.equal(data.selectedMessageGuid, "reply-to-guid");
    assert.equal(data.ddScan, true);
    assert.equal(data.tempGuid, "temp-1");
    assert.equal("subject" in data, false, "undefined fields are not sent");
});

test("sendAttachment securely stages and preserves bytes after a successful helper handoff", async () => {
    const t = new FakeTransport();
    const stager = new FakeAttachmentStager();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent, stager);
    const res = await sender.sendAttachment({
        chatGuid: "c",
        name: "pic.png",
        dataBase64: Buffer.from("hello-bytes").toString("base64")
    });
    assert.equal(res.guid, "GUID-1");
    assert.equal(t.lastRequest?.action, "send-attachment");
    const data = t.lastRequest?.data as Record<string, unknown>;
    assert.equal(data.chatGuid, "c");
    assert.equal(data.attachmentName, "pic.png");
    // The helper reads the path from `filePath` (not `attachmentPath`) — see MessageSender.
    assert.equal(data.filePath, "/test-secure-staging/pic.png");
    assert.equal("attachmentPath" in data, false, "legacy key must not be sent");
    assert.deepEqual(stager.staged[0], {
        name: "pic.png",
        data: Buffer.from("hello-bytes"),
        prepared: true,
        preserved: true,
        discarded: false
    });
});

test("successful attachment handoff logs safe metadata when deferred cleanup registration fails", async () => {
    const t = new FakeTransport();
    const capture = makeMessageSenderLogCapture();
    let prepared = false;
    let preserveAttempts = 0;
    let discardAttempts = 0;
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), capture.logger, {
        async stage(name, data) {
            assert.equal(name, MESSAGE_SENDER_PRIVATE_CANARIES[3]);
            assert.deepEqual(data, Buffer.from(MESSAGE_SENDER_PRIVATE_CANARIES[1]));
            return {
                filePath: MESSAGE_SENDER_PRIVATE_CANARIES[4],
                async prepareForHandoff() {
                    prepared = true;
                },
                async preserve() {
                    preserveAttempts += 1;
                    throw privateCleanupError("EACCES");
                },
                async discard() {
                    discardAttempts += 1;
                }
            };
        }
    });

    const result = await sender.sendAttachment({
        chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
        name: MESSAGE_SENDER_PRIVATE_CANARIES[3],
        dataBase64: Buffer.from(MESSAGE_SENDER_PRIVATE_CANARIES[1]).toString("base64"),
        tempGuid: MESSAGE_SENDER_PRIVATE_CANARIES[2]
    });

    assert.deepEqual(result, { guid: "GUID-1", viaPrivateApi: true });
    assert.equal(prepared, true);
    assert.equal(preserveAttempts, 1);
    assert.equal(discardAttempts, 0, "an acknowledged handoff remains preserved for the sweeper");
    assert.deepEqual(t.lastRequest?.data, {
        chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
        filePath: MESSAGE_SENDER_PRIVATE_CANARIES[4],
        attachmentName: MESSAGE_SENDER_PRIVATE_CANARIES[3],
        isAudioMessage: false,
        tempGuid: MESSAGE_SENDER_PRIVATE_CANARIES[2]
    });
    assertReviewedMessageSenderLogs(capture, [
        {
            level: "warn",
            message:
                "message-sender: attachment cleanup registration failed; dispatch=acknowledged; code=EACCES errno=5"
        }
    ]);
});

test("sendAttachment discards staged bytes when dispatch is definitely refused before handoff", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const stager = new FakeAttachmentStager();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent, stager);
    await assert.rejects(
        () => sender.sendAttachment({ chatGuid: "c", name: "f.bin", dataBase64: "AAAA" }),
        /requires the Private API/
    );
    assert.equal(stager.staged[0]!.prepared, true);
    assert.equal(stager.staged[0]!.preserved, false);
    assert.equal(stager.staged[0]!.discarded, true);
});

test("undispatched attachment discard failure logs safe metadata without masking the send error", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const capture = makeMessageSenderLogCapture();
    let prepared = false;
    let preserveAttempts = 0;
    let discardAttempts = 0;
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), capture.logger, {
        async stage() {
            return {
                filePath: MESSAGE_SENDER_PRIVATE_CANARIES[4],
                async prepareForHandoff() {
                    prepared = true;
                },
                async preserve() {
                    preserveAttempts += 1;
                },
                async discard() {
                    discardAttempts += 1;
                    throw privateCleanupError("EIO");
                }
            };
        }
    });

    await assert.rejects(
        () =>
            sender.sendAttachment({
                chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
                name: MESSAGE_SENDER_PRIVATE_CANARIES[3],
                dataBase64: Buffer.from(MESSAGE_SENDER_PRIVATE_CANARIES[1]).toString("base64"),
                tempGuid: MESSAGE_SENDER_PRIVATE_CANARIES[2]
            }),
        (error: unknown) =>
            error instanceof Error &&
            error.message === '"send-attachment" requires the Private API (helper not connected)'
    );
    assert.equal(prepared, true);
    assert.equal(preserveAttempts, 0);
    assert.equal(discardAttempts, 1);
    assertReviewedMessageSenderLogs(capture, [
        {
            level: "warn",
            message: "message-sender: staged attachment discard failed; dispatch=not-dispatched; code=EIO errno=5"
        }
    ]);
});

test("sendAttachment preserves staged bytes when the helper outcome is unknown", async () => {
    const t = new FakeTransport();
    t.send = async req => {
        t.lastRequest = req;
        throw new PrivateApiTransportError("outcome_unknown", "helper acknowledgement was lost");
    };
    const stager = new FakeAttachmentStager();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent, stager);

    await assert.rejects(
        () => sender.sendAttachment({ chatGuid: "c", name: "f.bin", dataBase64: "AAAA" }),
        (error: unknown) => error instanceof PrivateApiTransportError && error.dispatchState === "outcome_unknown"
    );
    assert.equal(stager.staged[0]!.prepared, true);
    assert.equal(stager.staged[0]!.preserved, true);
    assert.equal(stager.staged[0]!.discarded, false);
});

test("unknown-outcome cleanup failure logs safe metadata without masking the dispatch error", async () => {
    const t = new FakeTransport();
    const dispatchError = new PrivateApiTransportError(
        "outcome_unknown",
        `original dispatch error: ${MESSAGE_SENDER_PRIVATE_CANARIES.join(" | ")}`
    );
    t.send = async req => {
        t.lastRequest = req;
        throw dispatchError;
    };
    const capture = makeMessageSenderLogCapture();
    let preserveAttempts = 0;
    let discardAttempts = 0;
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), capture.logger, {
        async stage() {
            return {
                filePath: MESSAGE_SENDER_PRIVATE_CANARIES[4],
                async prepareForHandoff() {},
                async preserve() {
                    preserveAttempts += 1;
                    throw privateCleanupError("ENOSPC");
                },
                async discard() {
                    discardAttempts += 1;
                }
            };
        }
    });

    await assert.rejects(
        () =>
            sender.sendAttachment({
                chatGuid: MESSAGE_SENDER_PRIVATE_CANARIES[0],
                name: MESSAGE_SENDER_PRIVATE_CANARIES[3],
                dataBase64: Buffer.from(MESSAGE_SENDER_PRIVATE_CANARIES[1]).toString("base64"),
                tempGuid: MESSAGE_SENDER_PRIVATE_CANARIES[2]
            }),
        (error: unknown) => error === dispatchError
    );
    assert.equal(preserveAttempts, 1);
    assert.equal(discardAttempts, 0, "an outcome-unknown handoff remains preserved for the sweeper");
    assertReviewedMessageSenderLogs(capture, [
        {
            level: "warn",
            message:
                "message-sender: attachment cleanup registration failed; dispatch=outcome-unknown; code=ENOSPC errno=5"
        }
    ]);
});

test("sendReaction requires its own narrow helper gate", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await assert.rejects(
        () => sender.sendReaction({ chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love" }),
        // Typed and retryable: nothing was dispatched.
        (error: unknown) =>
            error instanceof Error &&
            (error as { status?: unknown }).status === 503 &&
            (error as { type?: unknown }).type === "imessage_reaction_unavailable"
    );
});

test("sendReaction uses only the narrow classic-tapback command and validates its ack", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent,
        undefined, undefined, undefined, new HelperIMessageReactionSender(t));
    assert.deepEqual(await sender.sendReaction({
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love", partIndex: 0
    }), { guid: "GUID-1", viaPrivateApi: true });
    assert.equal(t.lastRequest?.action, "send-narrow-reaction");
    assert.deepEqual(t.lastRequest?.data, {
        chatGuid: "iMessage;-;+15551234567",
        selectedMessageGuid: "m",
        partIndex: 0,
        reactionType: "love"
    });
    assert.equal("reactionEmoji" in (t.lastRequest?.data ?? {}), false);
    t.response = {};
    await assert.rejects(() => sender.sendReaction({
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love", partIndex: 0
    }), /returned no new reaction guid/);
});

test("sendReaction never sends emoji or multipart targets through the narrow command", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent,
        undefined, undefined, undefined, new HelperIMessageReactionSender(t));
    await assert.rejects(() => sender.sendReaction({
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "emoji", emoji: "🎉"
    }), /reaction input is invalid/);
    await assert.rejects(() => sender.sendReaction({
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love", partIndex: 1
    }), /reaction input is invalid/);
    await assert.rejects(() => sender.sendReaction({
        chatGuid: "iMessage;-;+15551234567", messageGuid: "m", reactionType: "love"
    }), /reaction input is invalid/);
    assert.equal(t.lastRequest, undefined);
});

test("markUnread sends mark-chat-unread and requires the Private API", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await sender.markUnread("iMessage;-;chat1");
    assert.equal(t.lastRequest?.action, "mark-chat-unread");
    assert.deepEqual(t.lastRequest?.data, { chatGuid: "iMessage;-;chat1" });
    t.connected = false;
    await assert.rejects(() => sender.markUnread("c"), /requires the Private API/);
});

test("deleteChat sends delete-chat and requires the Private API", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await sender.deleteChat("iMessage;-;chat1");
    assert.equal(t.lastRequest?.action, "delete-chat");
    assert.deepEqual(t.lastRequest?.data, { chatGuid: "iMessage;-;chat1" });
    t.connected = false;
    await assert.rejects(() => sender.deleteChat("c"), /requires the Private API/);
});

test("deleteMessage sends delete-message with the chat/message guid + partIndex (defaults 0); requires the Private API", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await sender.deleteMessage({ chatGuid: "c", messageGuid: "m", partIndex: 2 });
    assert.equal(t.lastRequest?.action, "delete-message");
    assert.deepEqual(t.lastRequest?.data, { chatGuid: "c", messageGuid: "m", partIndex: 2 });
    // partIndex defaults to 0 when omitted (matches unsend-message).
    await sender.deleteMessage({ chatGuid: "c", messageGuid: "m" });
    assert.deepEqual(t.lastRequest?.data, { chatGuid: "c", messageGuid: "m", partIndex: 0 });
    t.connected = false;
    await assert.rejects(() => sender.deleteMessage({ chatGuid: "c", messageGuid: "m" }), /requires the Private API/);
});

test("sendMultipart sends send-multipart with the parts and returns the GUID ack", async () => {
    const t = new FakeTransport();
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const res = await sender.sendMultipart({
        chatGuid: "c",
        parts: [
            { partIndex: 0, text: "hi " },
            { partIndex: 0, text: "@bob", mention: "+15551234567" }
        ],
        tempGuid: "temp-1"
    });
    assert.equal(res.viaPrivateApi, true);
    assert.equal(res.guid, "GUID-1");
    assert.equal(t.lastRequest?.action, "send-multipart");
    const data = t.lastRequest?.data as Record<string, unknown>;
    assert.equal(data.chatGuid, "c");
    assert.equal(data.tempGuid, "temp-1");
    assert.deepEqual(data.parts, [
        { partIndex: 0, text: "hi " },
        { partIndex: 0, text: "@bob", mention: "+15551234567" }
    ]);
    // Undefined optional fields are omitted (compact), just like sendText.
    assert.equal("selectedMessageGuid" in data, false);
    assert.equal("effectId" in data, false);
});

test("sendMultipart requires the Private API (mentions have no AppleScript fallback)", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await assert.rejects(
        () => sender.sendMultipart({ chatGuid: "c", parts: [{ partIndex: 0, text: "x" }] }),
        /requires the Private API/
    );
});

test("a Private-API error surfaces to the caller", async () => {
    const t = new FakeTransport();
    t.response = { error: "send failed" };
    const sender = new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);
    await assert.rejects(() => sender.sendText({ chatGuid: "c", text: "x" }), /send failed/);
});

test("serializeMessage projects a row to the v1 DTO with date + reaction decoding", () => {
    const dto = serializeMessage({
        guid: "g1",
        text: "hello",
        date: unixMsToAppleNanos(Date.UTC(2026, 0, 1)),
        is_from_me: 1,
        is_read: 1,
        associated_message_type: 0
    });
    assert.equal(dto.guid, "g1");
    assert.equal(dto.text, "hello");
    assert.equal(dto.dateCreated, Date.UTC(2026, 0, 1));
    assert.equal(dto.isFromMe, true);
    // associated_message_type 0 serializes to null (legacy ReactionIdToString)
    assert.equal(dto.associatedMessageType, null);

    // reaction codes become their legacy string name (NOT a number — wire compat)
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 2000 }).associatedMessageType, "love");
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 3001 }).associatedMessageType, "-like");
    // legacy sticker (1000) still maps to "sticker"
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 1000 }).associatedMessageType, "sticker");
    // non-reaction codes become the stringified number
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 5 }).associatedMessageType, "5");
});

test("serializeMessage preserves unnamed group-event actions as raw numeric values", () => {
    for (const groupActionType of [3, 5]) {
        const dto = serializeMessage({
            guid: `group-event-${groupActionType}`,
            item_type: 3,
            group_action_type: groupActionType
        });
        assert.equal(dto.itemType, 3);
        assert.equal(dto.groupActionType, groupActionType);
    }
});

test("serializeMessage decodes emoji + sticker tapbacks (macOS 15+) and carries the glyph", () => {
    // Emoji tapback: type 2006/3006 → "emoji"/"-emoji", glyph surfaced from associated_message_emoji.
    const add = serializeMessage({ guid: "g", associated_message_type: 2006, associated_message_emoji: "🎉" });
    assert.equal(add.associatedMessageType, "emoji");
    assert.equal(add.associatedMessageEmoji, "🎉");

    const remove = serializeMessage({ guid: "g", associated_message_type: 3006, associated_message_emoji: "🎉" });
    assert.equal(remove.associatedMessageType, "-emoji");
    assert.equal(remove.associatedMessageEmoji, "🎉");

    // Sticker tapback: type 2007/3007 → "sticker"/"-sticker" (previously leaked as the raw code).
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 2007 }).associatedMessageType, "sticker");
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 3007 }).associatedMessageType, "-sticker");

    // A classic tapback / a macOS 14- row (no emoji column) → null glyph, not undefined.
    assert.equal(serializeMessage({ guid: "g", associated_message_type: 2000 }).associatedMessageEmoji, null);
    assert.equal(serializeMessage({ guid: "g" }).associatedMessageEmoji, null);

    // Defensive: a stray glyph on a non-emoji type is not surfaced (gated on isEmojiReaction).
    assert.equal(
        serializeMessage({ guid: "g", associated_message_type: 2000, associated_message_emoji: "🎉" })
            .associatedMessageEmoji,
        null
    );
});

test("serializeMessage maps missing columns to null without throwing", () => {
    const dto = serializeMessage({ guid: "g" });
    assert.equal(dto.text, null);
    assert.equal(dto.dateCreated, null);
    assert.equal(dto.isFromMe, false);
    // delivered-tier flags default to false when the columns are absent (older macOS)
    assert.equal(dto.wasDeliveredQuietly, false);
    assert.equal(dto.didNotifyRecipient, false);
});

test("serializeMessage emits only a canonical bounded numeric reply part", () => {
    assert.equal(
        serializeMessage({
            guid: "reply",
            thread_originator_guid: "origin",
            thread_originator_part: "7:12:3"
        }).threadOriginatorPart,
        7
    );
    assert.equal(normalizeThreadOriginatorPart("0:0:0"), 0);
    for (const value of ["01:0:0", "1", "1:-1:0", "10001:0:0", "1:9007199254740992:0", 1, null]) {
        assert.equal(normalizeThreadOriginatorPart(value), null, String(value));
    }
    assert.equal(
        serializeMessage({ guid: "not-a-reply", thread_originator_part: "7:12:3" }).threadOriginatorPart,
        null
    );
});

test("serializeMessage emits dateRetracted (unsend) as Unix ms, and null when absent/zero", () => {
    // (a) A non-zero date_retracted (Cocoa nanoseconds) → converted to Unix ms.
    const when = Date.UTC(2026, 5, 30, 12, 0, 0);
    const retracted = serializeMessage({ guid: "g", date_retracted: unixMsToAppleNanos(when) });
    assert.equal(retracted.dateRetracted, when);

    // (b) Column absent (older macOS / not-yet-unsent) → null. Style (a): always-emitted key.
    const normal = serializeMessage({ guid: "g" });
    assert.equal("dateRetracted" in normal, true, "dateRetracted is always emitted (style (a))");
    assert.equal(normal.dateRetracted, null);

    // The 0 sentinel (present column, never retracted) also serializes to null.
    assert.equal(serializeMessage({ guid: "g", date_retracted: 0 }).dateRetracted, null);
});

test("serializeMessage emits the Apple delivered-tier flags", () => {
    const dto = serializeMessage({ guid: "g", was_delivered_quietly: 1, did_notify_recipient: 0 });
    assert.equal(dto.wasDeliveredQuietly, true);
    assert.equal(dto.didNotifyRecipient, false);
});

test("serializeMessage identifies Send-Later rows and normalizes their pending sent state", () => {
    // Real pending shape: Apple already stores raw is_sent=1. Wire isSent stays false until state 3.
    const pending = serializeMessage({ guid: "g", schedule_type: 2, schedule_state: 2, is_sent: 1 });
    assert.equal(pending.isScheduled, true);
    assert.equal(pending.isSent, false);

    const sent = serializeMessage({ guid: "g", schedule_type: 2, schedule_state: 3, is_sent: 1 });
    assert.equal(sent.isScheduled, true);
    assert.equal(sent.isSent, true);

    // Ordinary row (schedule_type 0) → key OMITTED entirely (byte-identical to before, style (b)).
    const normal = serializeMessage({ guid: "g", schedule_type: 0, is_sent: 1 });
    assert.equal("isScheduled" in normal, false);
    assert.equal(normal.isSent, true, "ordinary raw is_sent behavior is unchanged");

    // Absent column (older macOS) → key omitted.
    assert.equal("isScheduled" in serializeMessage({ guid: "g" }), false);
});

class ThrowingRunner implements AppleScriptRunner {
    calls = 0;
    constructor(private readonly failure: Error) {}
    async run(): Promise<string> {
        this.calls += 1;
        throw this.failure;
    }
}

test("classifyOsascriptFailure tells a killed or timed-out run from a script error or a failed start", () => {
    assert.deepEqual(classifyOsascriptFailure({ killed: true, signal: "SIGTERM", code: null }, ""), {
        kind: "timeout",
        exitCode: null
    });
    assert.deepEqual(classifyOsascriptFailure({ killed: false, code: 1 }, "execution error: AppleEvent timed out. (-1712)"), {
        kind: "timeout",
        exitCode: 1
    });
    assert.deepEqual(classifyOsascriptFailure({ killed: false, code: 1 }, "execution error: Can't get chat id (-1728)"), {
        kind: "script_error",
        exitCode: 1
    });
    assert.deepEqual(classifyOsascriptFailure({ code: "ENOENT" }, ""), { kind: "spawn_error", exitCode: null });
    assert.deepEqual(classifyOsascriptFailure({}, ""), { kind: "spawn_error", exitCode: null });
});

test("sendText fallback: a script error proves nothing was sent, so the request may be retried", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const runner = new ThrowingRunner(
        new OsascriptError("script_error", 1, "execution error: Messages got an error: Can't get chat id (-1728)")
    );
    const sender = new MessageSender(t, new AppleScriptFallback(runner, silent), silent);
    await assert.rejects(
        () => sender.sendText({ chatGuid: "iMessage;-;gone", text: "hi" }),
        (error: unknown) => {
            assert.ok(error instanceof MessageNotDispatchedError);
            assert.equal(messageDispatchMayHaveOccurred(error), false, "a proven non-send never retains the key");
            assert.equal(error.status, 503);
            assert.equal(error.type, "imessage_text_not_sent");
            assert.equal(error.retryable, true);
            return true;
        }
    );
    assert.equal(runner.calls, 1);
});

test("sendText fallback: a failed start also proves nothing was sent", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const sender = new MessageSender(
        t,
        new AppleScriptFallback(new ThrowingRunner(new OsascriptError("spawn_error", null, "spawn ENOENT")), silent),
        silent
    );
    await assert.rejects(
        () => sender.sendText({ chatGuid: "c", text: "hi" }),
        (error: unknown) => error instanceof MessageNotDispatchedError
    );
});

test("sendText fallback: a timeout keeps the uncertain-outcome classification", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const sender = new MessageSender(
        t,
        new AppleScriptFallback(new ThrowingRunner(new OsascriptError("timeout", null, "killed at the deadline")), silent),
        silent
    );
    await assert.rejects(
        () => sender.sendText({ chatGuid: "c", text: "hi" }),
        (error: unknown) => {
            assert.ok(error instanceof MessageDispatchError);
            assert.equal(messageDispatchMayHaveOccurred(error), true, "a timeout may already have sent");
            return true;
        }
    );
});

test("sendText fallback: an unclassified runner failure stays uncertain", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const sender = new MessageSender(
        t,
        new AppleScriptFallback(new ThrowingRunner(new Error("something else")), silent),
        silent
    );
    await assert.rejects(
        () => sender.sendText({ chatGuid: "c", text: "hi" }),
        (error: unknown) => error instanceof MessageDispatchError && messageDispatchMayHaveOccurred(error)
    );
});

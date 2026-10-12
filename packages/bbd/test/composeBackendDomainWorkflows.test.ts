import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OperationRegistry } from "../src/api/registry";
import { composeBackendDomainWorkflows } from "../src/bootstrap/composeBackendDomainWorkflows";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import type { ChatReader } from "../src/data/imessage/ChatReader";
import type { HandleReader } from "../src/data/imessage/HandleReader";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import type { MessageSender } from "../src/messaging/MessageSender";
import { IMessageTypingEventSource } from "../src/private-api/IMessageTypingEventSource";
import type { EventHandler } from "../src/private-api/PrivateApiTransport";
import type { WebhookSubscriber } from "../src/webhooks/WebhookSubscriber";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("domain-workflows-test", { level: "fatal" });

test("a typing-indicator from the Messages helper reaches messages:read sockets and webhooks", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-domain-workflows-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    t.after(() => {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    // Stands in for the authenticated Messages helper socket; the real typing filter sits on top of it.
    const helperHandlers: EventHandler[] = [];
    const helperSocket = {
        onEvent: (handler: EventHandler) => {
            helperHandlers.push(handler);
        }
    };
    const socketEvents: Array<{ scopes: readonly string[]; event: string; data: unknown }> = [];
    const authedEvents: Array<{ event: string; data: unknown }> = [];
    const webhookEvents: Array<{ event: string; data: unknown }> = [];

    composeBackendDomainWorkflows({
        registry: new OperationRegistry(),
        connection: database.connection,
        // A typing event never sends a message or reads chat.db, so these four are never called.
        sender: {} as unknown as MessageSender,
        chatReader: {} as unknown as ChatReader,
        handleReader: {} as unknown as HandleReader,
        attachmentReader: {} as unknown as AttachmentReader,
        logger: silent,
        scheduledSendIdempotency: new IdempotencyCache<unknown>(),
        scheduledAttachmentStager: new FakeAttachmentStager(),
        isExistingOneToOneIMessageChat: () => false,
        supportsNarrowPdf: () => false,
        supportsNarrowCaption: () => false,
        emitToAuthed: (event, data) => {
            authedEvents.push({ event, data });
        },
        emitToDeviceScopes: (scopes, event, data) => {
            socketEvents.push({ scopes, event, data });
        },
        attachScheduledMessageRevoker: () => undefined,
        webhooks: {
            operations: [],
            subscriber: {
                onEvent: async (event: string, data: unknown) => {
                    webhookEvents.push({ event, data });
                }
            } as unknown as WebhookSubscriber
        },
        notifications: { pushMessage: async () => undefined },
        errorReports: { ingestionOperations: [] },
        configStore: new InMemoryConfigStore(),
        chatDbPath: path.join(dir, "chat.db"),
        messagesDirectory: dir,
        userDataDirectory: dir,
        appleScriptRunner: { run: async () => "" },
        imessageTypingEvents: new IMessageTypingEventSource(helperSocket, true)
    });

    assert.equal(helperHandlers.length, 1, "the relay listens to the Messages helper's typing events");
    const typing = { guid: "iMessage;-;+15551234567", display: true };
    await helperHandlers[0]!("typing-indicator", typing, new AbortController().signal);

    assert.deepEqual(socketEvents, [{ scopes: ["messages:read"], event: "typing-indicator", data: typing }]);
    assert.deepEqual(webhookEvents, [{ event: "typing-indicator", data: typing }]);
    assert.deepEqual(authedEvents, [], "typing goes only through the messages:read emitter");
});

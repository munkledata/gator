import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { OperationRegistry } from "../src/api/registry";
import {
    composeBackendDomainWorkflows,
    type BackendDomainWorkflowsOptions
} from "../src/bootstrap/composeBackendDomainWorkflows";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import type { ChatReader } from "../src/data/imessage/ChatReader";
import type { HandleReader } from "../src/data/imessage/HandleReader";
import { STATUS_EVENT } from "../src/message-backup/MessageBackupService";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import type { MessageSender } from "../src/messaging/MessageSender";
import { IMessageTypingEventSource } from "../src/private-api/IMessageTypingEventSource";
import type { EventHandler } from "../src/private-api/PrivateApiTransport";
import type { WebhookSubscriber } from "../src/webhooks/WebhookSubscriber";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("domain-workflows-test", { level: "fatal" });

/**
 * Options for a composition that never sends a message or reads chat.db, so those four stand-ins
 * are never called. Each test replaces the parts it watches. The temp folder goes when the test ends.
 */
function testOptions(t: TestContext): BackendDomainWorkflowsOptions {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-domain-workflows-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    t.after(() => {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
        registry: new OperationRegistry(),
        connection: database.connection,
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
        emitToDashboard: () => undefined,
        emitToDeviceScopes: () => undefined,
        attachScheduledMessageRevoker: () => undefined,
        webhooks: {
            operations: [],
            subscriber: { onEvent: async () => undefined } as unknown as WebhookSubscriber
        },
        notifications: { pushMessage: async () => undefined },
        errorReports: { ingestionOperations: [] },
        configStore: new InMemoryConfigStore(),
        chatDbPath: path.join(dir, "chat.db"),
        messagesDirectory: dir,
        userDataDirectory: dir,
        appleScriptRunner: { run: async () => "" },
        imessageTypingEvents: new IMessageTypingEventSource({ onEvent: () => undefined }, true)
    };
}

test("a typing-indicator from the Messages helper reaches messages:read sockets and webhooks", async t => {
    // Stands in for the authenticated Messages helper socket; the real typing filter sits on top of it.
    const helperHandlers: EventHandler[] = [];
    const helperSocket = {
        onEvent: (handler: EventHandler) => {
            helperHandlers.push(handler);
        }
    };
    const socketEvents: Array<{ scopes: readonly string[]; event: string; data: unknown }> = [];
    const dashboardEvents: Array<{ event: string; data: unknown }> = [];
    const webhookEvents: Array<{ event: string; data: unknown }> = [];

    composeBackendDomainWorkflows({
        ...testOptions(t),
        emitToDashboard: (event, data) => {
            dashboardEvents.push({ event, data });
        },
        emitToDeviceScopes: (scopes, event, data) => {
            socketEvents.push({ scopes, event, data });
        },
        webhooks: {
            operations: [],
            subscriber: {
                onEvent: async (event: string, data: unknown) => {
                    webhookEvents.push({ event, data });
                }
            } as unknown as WebhookSubscriber
        },
        imessageTypingEvents: new IMessageTypingEventSource(helperSocket, true)
    });

    assert.equal(helperHandlers.length, 1, "the relay listens to the Messages helper's typing events");
    const typing = { guid: "iMessage;-;+15551234567", display: true };
    await helperHandlers[0]!("typing-indicator", typing, new AbortController().signal);

    assert.deepEqual(socketEvents, [{ scopes: ["messages:read"], event: "typing-indicator", data: typing }]);
    assert.deepEqual(webhookEvents, [{ event: "typing-indicator", data: typing }]);
    assert.deepEqual(dashboardEvents, [], "typing goes only through the messages:read emitter");
});

test("a scheduled-message change reaches messages:write phones and the dashboard, once each", async t => {
    const registry = new OperationRegistry();
    const phoneEvents: Array<{ scopes: readonly string[]; event: string; data: unknown }> = [];
    const dashboardEvents: Array<{ event: string; data: unknown }> = [];
    composeBackendDomainWorkflows({
        ...testOptions(t),
        registry,
        scheduledMessageNow: () => 1_000,
        emitToDashboard: (event, data) => {
            dashboardEvents.push({ event, data });
        },
        emitToDeviceScopes: (scopes, event, data) => {
            phoneEvents.push({ scopes, event, data });
        }
    });

    const create = registry.get("create-scheduled-message");
    assert.ok(create, "the scheduled-message operations are registered");
    await create.handler({ logger: silent } as never, {
        chatGuid: "iMessage;-;+15551234567",
        text: "later",
        scheduledFor: 2_000,
        method: "apple-script"
    });

    // The phones' broadcast is unchanged; the dashboard's socket, which is not in the phones' rooms,
    // gets the same event through its own room.
    assert.deepEqual(phoneEvents, [{ scopes: ["messages:write"], event: "scheduled-message-update", data: null }]);
    assert.deepEqual(dashboardEvents, [{ event: "scheduled-message-update", data: null }]);
});

/** Give a backup check that the mocked interval started time to finish (the stores are synchronous). */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

/**
 * Backups are on and no folder is chosen. A backup that never ran is due at once, so the first
 * scheduled check starts a run, which then fails for want of a folder: the run behind the E2E
 * "Last backup failed" flake. Expect that first check exactly `firstCheckMs` after start.
 */
async function expectFirstScheduledBackupAt(
    t: TestContext,
    firstCheckMs: number,
    messageBackupTickIntervalMs?: number
): Promise<void> {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const scheduledStates: unknown[] = [];
    const phoneEvents: string[] = [];
    const { backups } = composeBackendDomainWorkflows({
        ...testOptions(t),
        configStore: new InMemoryConfigStore({ messageBackupEnabled: true }),
        emitToDashboard: (event, data) => {
            const status = data as { state?: unknown; trigger?: unknown };
            if (event === STATUS_EVENT && status.trigger === "scheduled") scheduledStates.push(status.state);
        },
        emitToDeviceScopes: (_scopes, event) => {
            phoneEvents.push(event);
        },
        // Passed even when undefined, as backend.ts does.
        messageBackupTickIntervalMs
    });
    await backups.service.start();
    try {
        t.mock.timers.tick(firstCheckMs - 1);
        await settle();
        assert.deepEqual(scheduledStates, [], "no scheduled backup starts before the first check");

        t.mock.timers.tick(1);
        await settle();
    } finally {
        await backups.service.stop?.();
    }
    assert.deepEqual(scheduledStates, ["running", "failed"], "the first check starts the due backup");
    assert.deepEqual(phoneEvents, [], "backup status goes only to the dashboard's emitter, never to phones");
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

test("Message Backup first checks for a due backup after the tick interval the daemon is given", async t => {
    await expectFirstScheduledBackupAt(t, ONE_DAY_MS, ONE_DAY_MS);
});

test("without a tick interval Message Backup still checks for a due backup once a minute", async t => {
    await expectFirstScheduledBackupAt(t, 60_000);
});

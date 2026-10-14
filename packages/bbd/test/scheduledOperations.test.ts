import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
    AdminDashboardOperations,
    CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE,
    LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    SCHEDULED_MESSAGE_FIXTURE,
    UPDATED_SCHEDULED_MESSAGE_FIXTURE,
    UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    CreateScheduledMessageInputSchema as SharedCreateScheduledMessageInputSchema,
    DeleteAllScheduledMessagesInputSchema,
    DeleteAllScheduledMessagesResultSchema,
    DeleteScheduledMessageInputSchema,
    DeleteScheduledMessageResultSchema,
    ListScheduledMessagesInputSchema,
    ListScheduledMessagesResultSchema,
    ScheduledMessageResultSchema,
    UpdateScheduledMessageInputSchema as SharedUpdateScheduledMessageInputSchema
} from "@bluebubbles/admin-contract";
import {
    buildScheduledOperations,
    CreateScheduledMessageInputSchema,
    UpdateScheduledMessageInputSchema
} from "../src/api/operations/scheduledOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { rcsChatGuid } from "../src/rcs/rcsProviderIdentity";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import { InMemoryScheduledMessageStore, type ScheduledMessageStore } from "../src/scheduled/ScheduledMessage";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const logger = createConsoleLogger("scheduled-operations-test", { level: "fatal" });
const ctx = { logger };
const auth = { password: "pw" };

/** Exercise the only supported private-byte read path, then re-arm the test row for later edits. */
async function claimAttachmentDataForTest(
    store: Pick<ScheduledMessageStore, "claim" | "resetStuck">,
    id: string
): Promise<string | undefined> {
    const claim = await store.claim(id, Number.MAX_SAFE_INTEGER);
    if (claim) assert.equal(await store.resetStuck(), 1, "the test claim is returned to pending");
    return claim?.attachmentData;
}

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

/** Hold the first two writes after their request-time reads so update interleavings are deterministic. */
class TwoGateInMemoryScheduledMessageStore extends InMemoryScheduledMessageStore {
    readonly #entered = [deferredVoid(), deferredVoid()] as const;
    readonly #released = [deferredVoid(), deferredVoid()] as const;
    #nextUpdate = 0;

    async waitUntilUpdateEntered(index: 0 | 1): Promise<void> {
        let timeout: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                this.#entered[index].promise,
                new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(
                        () => reject(new Error(`scheduled update ${index} did not reach the store gate`)),
                        5_000
                    );
                })
            ]);
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }

    releaseUpdate(index: 0 | 1): void {
        this.#released[index].resolve();
    }

    releaseAllUpdates(): void {
        this.#released.forEach(gate => gate.resolve());
    }

    override async update(...args: Parameters<InMemoryScheduledMessageStore["update"]>) {
        const index = this.#nextUpdate++;
        const entered = this.#entered[index];
        const released = this.#released[index];
        if (entered && released) {
            entered.resolve();
            await released.promise;
        }
        return super.update(...args);
    }
}

async function executeNamed(store: InMemoryScheduledMessageStore, name: string, input: unknown, now = 1000) {
    const operation = buildScheduledOperations({ store, now: () => now }).find(item => item.name === name)!;
    return executeOperation(operation, { input, credential: "pw" }, ctx, auth);
}

test("scheduled-message CREATE and UPDATE spread the exact shared contracts and fixtures", () => {
    const operations = buildScheduledOperations({ store: new InMemoryScheduledMessageStore() });
    const create = operations.find(
        operation => operation.name === AdminDashboardOperations.createScheduledMessage.name
    )!;
    const update = operations.find(
        operation => operation.name === AdminDashboardOperations.updateScheduledMessage.name
    )!;

    assert.deepEqual(
        { name: create.name, method: create.method, path: create.path },
        {
            name: AdminDashboardOperations.createScheduledMessage.name,
            method: AdminDashboardOperations.createScheduledMessage.method,
            path: AdminDashboardOperations.createScheduledMessage.path
        }
    );
    assert.equal(create.auth, true);
    assert.notEqual(create.adminOnly, true);
    assert.equal(CreateScheduledMessageInputSchema, SharedCreateScheduledMessageInputSchema);
    assert.equal(create.input, SharedCreateScheduledMessageInputSchema);
    assert.equal(create.input, AdminDashboardOperations.createScheduledMessage.inputSchema);
    assert.equal(create.outputSchema, ScheduledMessageResultSchema);
    assert.equal(create.outputSchema, AdminDashboardOperations.createScheduledMessage.outputSchema);
    assert.deepEqual(create.examples?.[0], {
        name: "one-time-message",
        summary: "Schedule a one-time AppleScript message",
        input: CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
        output: SCHEDULED_MESSAGE_FIXTURE
    });

    assert.deepEqual(
        { name: update.name, method: update.method, path: update.path },
        {
            name: AdminDashboardOperations.updateScheduledMessage.name,
            method: AdminDashboardOperations.updateScheduledMessage.method,
            path: AdminDashboardOperations.updateScheduledMessage.path
        }
    );
    assert.equal(update.auth, true);
    assert.notEqual(update.adminOnly, true);
    assert.equal(UpdateScheduledMessageInputSchema, SharedUpdateScheduledMessageInputSchema);
    assert.equal(update.input, SharedUpdateScheduledMessageInputSchema);
    assert.equal(update.input, AdminDashboardOperations.updateScheduledMessage.inputSchema);
    assert.equal(update.outputSchema, ScheduledMessageResultSchema);
    assert.equal(update.outputSchema, AdminDashboardOperations.updateScheduledMessage.outputSchema);
    assert.deepEqual(update.examples?.[0], {
        name: "edit-message-text",
        summary: "Edit a pending scheduled message",
        input: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
        output: UPDATED_SCHEDULED_MESSAGE_FIXTURE
    });
});

test("shared create/update validation preserves nested precedence, flat compatibility, and number coercion", async () => {
    const store = new InMemoryScheduledMessageStore({
        genId: () => SCHEDULED_MESSAGE_FIXTURE.id,
        now: () => 1000
    });
    const created = await executeNamed(store, "create-scheduled-message", {
        payload: {
            chatGuid: "nested-chat",
            message: "nested create",
            method: "apple-script"
        },
        chatGuid: "flat-chat",
        text: "flat create",
        method: "private-api",
        scheduledFor: "5000",
        schedule: { type: "recurring", interval: "2", intervalType: "daily" }
    });

    assert.equal(created.status, 200);
    assert.deepEqual(created.data, {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        chatGuid: "nested-chat",
        text: "nested create",
        scheduledFor: 5000,
        status: "pending",
        schedule: { type: "recurring", interval: 2, intervalType: "daily" },
        method: "apple-script"
    });

    const updated = await executeNamed(store, "update-scheduled-message", {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        payload: { message: "nested update" },
        text: "flat update",
        scheduledFor: "6000"
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.data, {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        chatGuid: "nested-chat",
        text: "nested update",
        scheduledFor: 6000,
        status: "pending",
        schedule: { type: "recurring", interval: 2, intervalType: "daily" },
        method: "apple-script"
    });

    assert.equal(
        SharedCreateScheduledMessageInputSchema.safeParse(CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE).success,
        true,
        "the flat browser create fixture remains accepted"
    );
    assert.equal(
        SharedUpdateScheduledMessageInputSchema.safeParse(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE).success,
        true,
        "the flat browser update fixture remains accepted"
    );
});

test("one-time narrow scheduled PDF creates, lists without bytes, blocks edit, and cancels", async () => {
    const chatGuid = "iMessage;-;+15551234567";
    const attachmentData = Buffer.from("%PDF-1.7\nsmall scheduled PDF").toString("base64");
    const store = new InMemoryScheduledMessageStore({ now: () => 1000 });
    const operations = buildScheduledOperations({
        store,
        now: () => 1000,
        canSendNarrowAttachment: () => true,
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        supportsNarrowPdf: () => true,
        supportsNarrowCaption: () => true
    });
    const execute = (name: string, input: unknown) =>
        executeOperation(
            operations.find(operation => operation.name === name)!,
            { input, credential: "pw" },
            ctx,
            auth
        );
    const created = await execute("create-scheduled-message", {
        chatGuid,
        text: "Caption",
        scheduledFor: 5000,
        method: "narrow-attachment",
        attachmentName: "note.pdf",
        attachmentData
    });
    assert.equal(created.status, 200);
    const id = (created.data as { id: string }).id;
    assert.equal((created.data as { method: string }).method, "narrow-attachment");
    assert.equal((created.data as { attachmentName: string }).attachmentName, "note.pdf");
    assert.equal(JSON.stringify(created.data).includes(attachmentData), false);
    assert.equal(await claimAttachmentDataForTest(store, id), attachmentData);

    const listed = await execute("list-scheduled-messages", {});
    assert.equal(listed.status, 200);
    assert.equal(JSON.stringify(listed.data).includes(attachmentData), false);
    assert.equal(
        (listed.data as { scheduledMessages: Array<{ method: string }> }).scheduledMessages[0]?.method,
        "narrow-attachment"
    );
    assert.equal((await execute("update-scheduled-message", { id, text: "changed" })).status, 400);
    assert.equal((await execute("delete-scheduled-message", { id })).status, 200);
    assert.equal(await store.get(id), undefined);

    const badType = await execute("create-scheduled-message", {
        chatGuid,
        text: "",
        scheduledFor: 5000,
        method: "narrow-attachment",
        attachmentName: "wrong.pdf",
        attachmentData: Buffer.from([0xff, 0xd8, 0xff]).toString("base64")
    });
    assert.equal(badType.status, 400, "extension and magic bytes must agree before storage");
    assert.equal((await store.list()).length, 0);
});

test("create rejects malformed schedules, methods, attachments, base64, and unsupported AppleScript fidelity", async () => {
    const base = { chatGuid: "c", text: "later", scheduledFor: 1001 };
    const invalidInputs: unknown[] = [
        { ...base, schedule: { type: "recurring", intervalType: "daily" } },
        { ...base, schedule: { type: "recurring", interval: 1 } },
        { ...base, schedule: { type: "recurring", interval: 0, intervalType: "daily" } },
        { ...base, method: "carrier-pigeon" },
        { ...base, payload: { method: "carrier-pigeon" } },
        { ...base, method: "private-api" },
        { ...base, attachmentName: "photo.png" },
        { ...base, attachmentData: "cGhvdG8=" },
        { ...base, attachmentName: "photo.png", attachmentData: "not base64" },
        { ...base, attachmentName: null, attachmentData: null },
        { ...base, payload: { attachmentName: null, attachmentData: null } },
        { ...base, method: "apple-script", attachmentName: "photo.png", attachmentData: "cGhvdG8=" },
        { ...base, method: "apple-script", subject: "Subject" },
        { ...base, method: "apple-script", effectId: "effect" },
        { ...base, method: "apple-script", selectedMessageGuid: "reply" },
        { ...base, method: "apple-script", partIndex: 1 }
    ];

    for (const input of invalidInputs) {
        const store = new InMemoryScheduledMessageStore();
        const result = await executeNamed(store, "create-scheduled-message", input);
        assert.equal(result.status, 400, `expected invalid create to fail: ${JSON.stringify(input)}`);
        assert.equal((await store.list()).length, 0, "an invalid request must not persist a row");
    }
});

test("a valid legacy nested recurring plain-text message survives strict validation", async () => {
    const store = new InMemoryScheduledMessageStore();
    const result = await executeNamed(store, "create-scheduled-message", {
        payload: {
            chatGuid: "iMessage;-;+1555",
            message: "caption",
            method: "apple-script"
        },
        scheduledFor: 1001,
        schedule: { type: "recurring", interval: 2, intervalType: "daily" }
    });

    assert.equal(result.status, 200);
    const created = result.data as { method?: string; schedule?: { interval?: number }; attachmentName?: string };
    assert.equal(created.method, "apple-script");
    assert.equal(created.schedule?.interval, 2);
    assert.equal(created.attachmentName, undefined);
});

test("create and scheduledFor patches must be strictly later than the injected clock", async () => {
    const store = new InMemoryScheduledMessageStore();
    const createAtNow = await executeNamed(
        store,
        "create-scheduled-message",
        { chatGuid: "c", text: "now", scheduledFor: 1000 },
        1000
    );
    assert.equal(createAtNow.status, 400);
    assert.match(createAtNow.error?.message ?? "", /strictly in the future/);

    const created = await store.create({ chatGuid: "c", text: "existing", scheduledFor: 5000 });
    const patchAtNow = await executeNamed(
        store,
        "update-scheduled-message",
        { id: created.id, scheduledFor: 1000 },
        1000
    );
    assert.equal(patchAtNow.status, 400);
    assert.equal((await store.get(created.id))!.scheduledFor, 5000, "rejected patch leaves the row unchanged");

    const futurePatch = await executeNamed(
        store,
        "update-scheduled-message",
        { id: created.id, scheduledFor: 1001 },
        1000
    );
    assert.equal(futurePatch.status, 200);
    assert.equal((futurePatch.data as { scheduledFor: number }).scheduledFor, 1001);
});

// A current-shape RCS chat GUID built from a fake provider epoch of the accepted shape.
const RCS_CHAT = rcsChatGuid("conversation", `gpe1_${"A".repeat(43)}`);
const REFUSED_RCS_CHAT = {
    status: 400,
    message: "Bad Request",
    error: {
        message: "scheduled messages cannot be sent to RCS chats",
        type: "invalid_scheduled_message",
        retryable: false
    }
};

test("create refuses an RCS chat in flat, nested, and lower-case forms and stores nothing", async () => {
    const store = new InMemoryScheduledMessageStore();
    for (const input of [
        { chatGuid: RCS_CHAT, text: "hi", scheduledFor: 5000 },
        { chatGuid: "rcs;-;legacy", text: "hi", scheduledFor: 5000 },
        { payload: { chatGuid: RCS_CHAT, message: "hi" }, scheduledFor: 5000 }
    ]) {
        const result = await executeNamed(store, "create-scheduled-message", input);
        assert.deepEqual(result, REFUSED_RCS_CHAT, `expected an RCS refusal: ${JSON.stringify(input)}`);
    }
    assert.deepEqual(await store.list(), [], "a refused create stores nothing");
});

test("an edit cannot move a scheduled message to an RCS chat", async () => {
    const store = new InMemoryScheduledMessageStore();
    const row = await store.create({ chatGuid: "iMessage;-;+15550000001", text: "existing", scheduledFor: 5000 });
    for (const patch of [{ chatGuid: RCS_CHAT }, { payload: { chatGuid: RCS_CHAT } }]) {
        const result = await executeNamed(store, "update-scheduled-message", { id: row.id, ...patch });
        assert.deepEqual(result, REFUSED_RCS_CHAT, `expected an RCS refusal: ${JSON.stringify(patch)}`);
    }
    assert.equal((await store.get(row.id))!.chatGuid, "iMessage;-;+15550000001", "the refused edit changes nothing");
});

test("an already-stored RCS row cannot be edited in place but can move to another chat or be deleted", async () => {
    const store = new InMemoryScheduledMessageStore();
    // Written straight to the store, the way a row saved before the API refused RCS chats would exist.
    const oldRow = await store.create({ chatGuid: RCS_CHAT, text: "old", scheduledFor: 5000 });
    const otherOldRow = await store.create({ chatGuid: RCS_CHAT, text: "other", scheduledFor: 6000 });

    for (const patch of [{ text: "edited" }, {}]) {
        const result = await executeNamed(store, "update-scheduled-message", { id: oldRow.id, ...patch });
        assert.deepEqual(result, REFUSED_RCS_CHAT, `expected an RCS refusal: ${JSON.stringify(patch)}`);
    }
    assert.equal((await store.get(oldRow.id))!.text, "old", "the refused edit changes nothing");

    const moved = await executeNamed(store, "update-scheduled-message", {
        id: oldRow.id,
        chatGuid: "iMessage;-;+15550000001"
    });
    assert.equal(moved.status, 200, "moving the row to a non-RCS chat is still allowed");
    assert.equal((await store.get(oldRow.id))!.chatGuid, "iMessage;-;+15550000001");

    assert.equal((await executeNamed(store, "delete-scheduled-message", { id: otherOldRow.id })).status, 200);
    assert.equal(await store.get(otherOldRow.id), undefined, "an RCS row can still be deleted");
});

test("update rejects malformed request fields and AppleScript-incompatible merged fidelity", async () => {
    const invalidPatches: Record<string, unknown>[] = [
        { schedule: { type: "recurring", interval: 1 } },
        { method: "invalid" },
        { attachmentName: "photo.png" },
        { attachmentData: null },
        { attachmentName: null },
        { attachmentName: null, attachmentData: "cGhvdG8=" },
        { attachmentName: "photo.png", attachmentData: null },
        { payload: { attachmentName: null, attachmentData: "cGhvdG8=" } },
        { attachmentName: "photo.png", attachmentData: "invalid" },
        { attachmentName: "photo.png", attachmentData: "cGhvdG8=" },
        { method: "private-api" },
        { subject: "Subject" },
        { selectedMessageGuid: "reply" },
        { partIndex: 1 },
        { method: "apple-script", effectId: "effect" }
    ];
    for (const patch of invalidPatches) {
        const store = new InMemoryScheduledMessageStore();
        const created = await store.create({ chatGuid: "c", text: "existing", scheduledFor: 5000 });
        const result = await executeNamed(store, "update-scheduled-message", { id: created.id, ...patch });
        assert.equal(result.status, 400, `expected invalid update to fail: ${JSON.stringify(patch)}`);
    }

    const store = new InMemoryScheduledMessageStore();
    const rich = await store.create({
        chatGuid: "c",
        text: "existing",
        scheduledFor: 5000,
        method: "private-api",
        subject: "Subject"
    });
    const incompatibleMethod = await executeNamed(store, "update-scheduled-message", {
        id: rich.id,
        method: "apple-script"
    });
    assert.equal(incompatibleMethod.status, 400, "the merged existing subject is considered");
    assert.equal((await store.get(rich.id))!.method, "private-api");
});

test("attachment update omits to preserve, rejects replacement, and uses two nulls to remove", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid: "c",
        text: "caption",
        scheduledFor: 5000,
        method: "private-api",
        attachmentName: "original.png",
        attachmentData: "b3JpZ2luYWw="
    });

    const preserved = await executeNamed(store, "update-scheduled-message", {
        id: created.id,
        text: "edited caption"
    });
    assert.equal(preserved.status, 200);
    assert.equal((preserved.data as { attachmentName?: string }).attachmentName, "original.png");
    assert.equal(
        await claimAttachmentDataForTest(store, created.id),
        undefined,
        "retired private-api rows do not expose attachment bytes to dispatch"
    );
    assert.equal(
        Object.hasOwn(preserved.data as object, "attachmentData"),
        false,
        "private bytes never enter the strict result"
    );

    const rejectedReplacement = await executeNamed(store, "update-scheduled-message", {
        id: created.id,
        attachmentName: "replacement.png",
        attachmentData: "cmVwbGFjZW1lbnQ="
    });
    assert.equal(rejectedReplacement.status, 400);
    assert.equal(rejectedReplacement.error?.type, "validation");
    assert.match(
        rejectedReplacement.error?.message ?? "",
        /scheduled attachments cannot be added or replaced because Private API is retired/
    );
    assert.equal(await claimAttachmentDataForTest(store, created.id), undefined);

    const removed = await executeNamed(store, "update-scheduled-message", {
        id: created.id,
        attachmentName: null,
        attachmentData: null
    });
    assert.equal(removed.status, 200);
    assert.equal(Object.hasOwn(removed.data as object, "attachmentName"), false);
    assert.equal(Object.hasOwn(removed.data as object, "attachmentData"), false);
    assert.equal((await store.get(created.id))!.attachmentName, undefined);
    assert.equal(await claimAttachmentDataForTest(store, created.id), undefined, "removal deletes the private blob");
});

test("attachment removal cannot leave an empty scheduled send and can make AppleScript compatible", async () => {
    const emptyStore = new InMemoryScheduledMessageStore();
    const attachmentOnly = await emptyStore.create({
        chatGuid: "c",
        text: "",
        scheduledFor: 5000,
        method: "private-api",
        attachmentName: "only.png",
        attachmentData: "b25seQ=="
    });
    const rejected = await executeNamed(emptyStore, "update-scheduled-message", {
        id: attachmentOnly.id,
        attachmentName: null,
        attachmentData: null
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.error?.message ?? "", /text is required when removing/);
    assert.equal((await emptyStore.get(attachmentOnly.id))!.attachmentName, "only.png");
    assert.equal(await claimAttachmentDataForTest(emptyStore, attachmentOnly.id), undefined);

    const compatibleStore = new InMemoryScheduledMessageStore();
    const rich = await compatibleStore.create({
        chatGuid: "c",
        text: "caption",
        scheduledFor: 5000,
        method: "private-api",
        attachmentName: "photo.png",
        attachmentData: "cGhvdG8="
    });
    const compatible = await executeNamed(compatibleStore, "update-scheduled-message", {
        id: rich.id,
        method: "apple-script",
        attachmentName: null,
        attachmentData: null
    });
    assert.equal(compatible.status, 200);
    assert.equal((compatible.data as { method?: string }).method, "apple-script");
    assert.equal(Object.hasOwn(compatible.data as object, "attachmentName"), false);
    assert.equal(await claimAttachmentDataForTest(compatibleStore, rich.id), undefined);
});

test("a retired subject edit is rejected while a concurrent AppleScript conversion commits", async () => {
    const store = new TwoGateInMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid: "c",
        text: "existing",
        scheduledFor: 5000,
        method: "private-api"
    });
    let notifications = 0;
    const update = buildScheduledOperations({
        store,
        now: () => 1000,
        onChange: () => {
            notifications += 1;
        }
    }).find(operation => operation.name === "update-scheduled-message")!;
    const executeUpdate = (input: unknown) => executeOperation(update, { input, credential: "pw" }, ctx, auth);

    const methodUpdate = executeUpdate({ id: created.id, method: "apple-script" });
    let subjectUpdate: ReturnType<typeof executeUpdate> | undefined;
    try {
        await store.waitUntilUpdateEntered(0);
        subjectUpdate = executeUpdate({ id: created.id, subject: "Subject" });
        const subjectResult = await subjectUpdate;

        assert.equal(subjectResult.status, 400);
        assert.equal(subjectResult.error?.type, "validation");
        assert.match(
            subjectResult.error?.message ?? "",
            /subject, effect, and reply fidelity cannot be added because Private API is retired/
        );

        store.releaseUpdate(0);
        const methodResult = await methodUpdate;

        assert.equal(methodResult.status, 200);
    } finally {
        store.releaseAllUpdates();
        await Promise.allSettled([methodUpdate, ...(subjectUpdate ? [subjectUpdate] : [])]);
    }

    const final = (await store.get(created.id))!;
    assert.equal(final.method, "apple-script");
    assert.equal(final.subject, undefined, "the rejected subject never enters the stored row");
    assert.equal(notifications, 1, "only the committed update notifies observers");
});

test("concurrent text clearing and attachment removal cannot leave an empty scheduled send", async () => {
    const store = new TwoGateInMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid: "c",
        text: "caption",
        scheduledFor: 5000,
        method: "private-api",
        attachmentName: "original.png",
        attachmentData: "b3JpZ2luYWw="
    });
    let notifications = 0;
    const update = buildScheduledOperations({
        store,
        now: () => 1000,
        onChange: () => {
            notifications += 1;
        }
    }).find(operation => operation.name === "update-scheduled-message")!;
    const executeUpdate = (input: unknown) => executeOperation(update, { input, credential: "pw" }, ctx, auth);

    const textUpdate = executeUpdate({
        id: created.id,
        text: ""
    });
    let removalUpdate: ReturnType<typeof executeUpdate> | undefined;
    try {
        await store.waitUntilUpdateEntered(0);
        removalUpdate = executeUpdate({
            id: created.id,
            attachmentName: null,
            attachmentData: null
        });
        await store.waitUntilUpdateEntered(1);

        store.releaseUpdate(0);
        const textResult = await textUpdate;
        store.releaseUpdate(1);
        const removalResult = await removalUpdate;

        assert.equal(textResult.status, 200);
        assert.equal(Object.hasOwn(textResult.data as object, "attachmentData"), false);
        assert.deepEqual(removalResult, {
            status: 400,
            message: "Bad Request",
            error: {
                message: "text is required when removing the existing attachment",
                type: "invalid_scheduled_message",
                retryable: false
            }
        });
    } finally {
        store.releaseAllUpdates();
        await Promise.allSettled([textUpdate, ...(removalUpdate ? [removalUpdate] : [])]);
    }

    const final = (await store.get(created.id))!;
    assert.equal(final.text, "");
    assert.equal(final.attachmentName, "original.png");
    assert.equal(
        await claimAttachmentDataForTest(store, created.id),
        undefined,
        "retired private-api bytes remain unavailable to dispatch"
    );
    assert.equal(notifications, 1, "only the committed update notifies observers");
});

test("edit, delete, and delete-all return 409 instead of claiming an in-flight send was cancelled", async () => {
    const store = new InMemoryScheduledMessageStore();
    const sending = await store.create({ chatGuid: "c", text: "already dispatching", scheduledFor: 1000 });
    const pending = await store.create({ chatGuid: "c", text: "leave this too", scheduledFor: 5000 });
    await store.claim(sending.id, 1000);

    for (const [name, input, type] of [
        ["update-scheduled-message", { id: sending.id, text: "too late" }, "scheduled_message_not_editable"],
        ["delete-scheduled-message", { id: sending.id }, "scheduled_message_in_flight"],
        ["delete-scheduled-messages", {}, "scheduled_message_in_flight"]
    ] as const) {
        const result = await executeNamed(store, name, input);
        assert.equal(result.status, 409, `${name} must report an in-flight conflict`);
        assert.equal(result.error?.type, type);
    }

    assert.equal((await store.get(sending.id))!.text, "already dispatching", "the edit did not change the send");
    assert.deepEqual(
        (await store.list()).map(message => message.id),
        [sending.id, pending.id],
        "delete-all is all-or-nothing while any row is sending"
    );
});

test("sent and failed schedules are immutable history instead of silently pretending to re-arm", async () => {
    const store = new InMemoryScheduledMessageStore();
    const sent = await store.create({ chatGuid: "c", text: "sent", scheduledFor: 1000 });
    const failed = await store.create({ chatGuid: "c", text: "failed", scheduledFor: 1000 });
    await store.claim(sent.id, 1000);
    await store.claim(failed.id, 1000);
    await store.markSent(sent.id, 1000, 2000);
    await store.markFailed(failed.id, 1000, "delivery failed");

    for (const id of [sent.id, failed.id]) {
        const result = await executeNamed(
            store,
            "update-scheduled-message",
            { id, text: "misleading edit", scheduledFor: 5000 },
            1000
        );
        assert.equal(result.status, 409);
        assert.equal(result.error?.type, "scheduled_message_not_editable");
        assert.equal(result.error?.message, "only pending scheduled messages can be edited");
    }

    assert.equal((await store.get(sent.id))!.text, "sent");
    assert.equal((await store.get(failed.id))!.text, "failed");
});

test("successful CRUD notifies exactly once after persistence; rejected and empty mutations do not", async () => {
    const store = new InMemoryScheduledMessageStore({ now: () => 1000 });
    const observed: Array<Array<{ id: string; text: string }>> = [];
    const operations = buildScheduledOperations({
        store,
        now: () => 1000,
        onChange: async () => {
            observed.push((await store.list()).map(message => ({ id: message.id, text: message.text })));
        }
    });
    const byName = (name: string) => operations.find(operation => operation.name === name)!;
    const execute = (name: string, input: unknown) =>
        executeOperation(byName(name), { input, credential: "pw" }, ctx, auth);

    const created = await execute("create-scheduled-message", {
        chatGuid: "c",
        text: "before",
        scheduledFor: 5000
    });
    const id = (created.data as { id: string }).id;
    assert.deepEqual(observed, [[{ id, text: "before" }]], "create callback observes the committed row");

    await execute("update-scheduled-message", { id, text: "after" });
    assert.deepEqual(observed[1], [{ id, text: "after" }], "update callback observes the committed edit");

    assert.equal((await execute("update-scheduled-message", { id })).status, 200, "empty patch is a valid no-op");
    assert.equal(observed.length, 2, "empty update does not notify");

    await execute("delete-scheduled-message", { id });
    assert.deepEqual(observed[2], [], "delete callback observes the row already removed");

    await store.create({ chatGuid: "c", text: "one", scheduledFor: 5000 });
    await store.create({ chatGuid: "c", text: "two", scheduledFor: 6000 });
    const removed = await execute("delete-scheduled-messages", {});
    assert.deepEqual(removed.data, { removed: 2 });
    assert.deepEqual(observed[3], [], "delete-all callback observes the collection already cleared");

    assert.equal((await execute("delete-scheduled-messages", {})).status, 200, "empty delete-all is a valid no-op");
    assert.equal((await execute("delete-scheduled-message", { id: "missing" })).status, 404);
    assert.equal(
        (await execute("create-scheduled-message", { chatGuid: "c", text: "invalid", scheduledFor: 1000 })).status,
        400
    );
    assert.equal(observed.length, 4, "no-op and rejected operations do not notify");
});

test("throwing and rejected delete notifications are suppressed after the durable store effect", async () => {
    const privateCanary =
        "violet schedule sink password=private /Users/alice/message.txt https://user:pass@example.test/?token=x";
    for (const [label, operationName, onChange] of [
        [
            "throw",
            "delete-scheduled-message",
            () => {
                throw Object.assign(new Error(privateCanary), { code: "EIO" });
            }
        ],
        [
            "reject",
            "delete-scheduled-messages",
            () => Promise.reject(Object.assign(new Error(privateCanary), { code: "EIO" }))
        ]
    ] as const) {
        const logCalls: Array<{ message: string; args: unknown[] }> = [];
        let capturingLogger!: Logger;
        const record = (message: string, ...args: unknown[]): void => {
            logCalls.push({ message, args });
        };
        capturingLogger = {
            trace: record,
            debug: record,
            info: record,
            warn: record,
            error: record,
            fatal: record,
            child: () => capturingLogger
        };
        const store = new InMemoryScheduledMessageStore();
        const first = await store.create({ chatGuid: "c", text: label, scheduledFor: 5000 });
        if (operationName === "delete-scheduled-messages") {
            await store.create({ chatGuid: "c", text: "second", scheduledFor: 6000 });
        }
        const operation = buildScheduledOperations({ store, now: () => 1000, onChange }).find(
            item => item.name === operationName
        )!;
        const result = await executeOperation(
            operation,
            {
                input: operationName === "delete-scheduled-message" ? { id: first.id } : {},
                credential: "pw"
            },
            { logger: capturingLogger },
            auth
        );

        assert.equal(result.status, 200, `${label} sink cannot turn a committed delete into a failure`);
        assert.deepEqual(
            result.data,
            operationName === "delete-scheduled-message"
                ? DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE
                : DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE
        );
        assert.deepEqual(await store.list(), [], "the notification observes an already-committed delete");
        assert.deepEqual(
            logCalls,
            [
                {
                    message: "scheduled-message-update notification failed after persistence; code=EIO",
                    args: []
                }
            ],
            `${label} sink failure is logged as one reviewed string`
        );
        assert.ok(!JSON.stringify(logCalls).includes(privateCanary));
    }
});

test("scheduled-message LIST spreads the shared passthrough contract and has no store effect", async () => {
    const store = new InMemoryScheduledMessageStore({
        genId: () => SCHEDULED_MESSAGE_FIXTURE.id,
        now: () => 1_700_000_000_000
    });
    await store.create({
        chatGuid: SCHEDULED_MESSAGE_FIXTURE.chatGuid,
        text: SCHEDULED_MESSAGE_FIXTURE.text,
        scheduledFor: SCHEDULED_MESSAGE_FIXTURE.scheduledFor,
        schedule: { type: "once" },
        method: "apple-script"
    });
    const before = await store.list();
    let notifications = 0;
    const operation = buildScheduledOperations({
        store,
        onChange: () => {
            notifications += 1;
        }
    }).find(item => item.name === "list-scheduled-messages")!;

    assert.equal(operation.name, AdminDashboardOperations.listScheduledMessages.name);
    assert.equal(operation.method, AdminDashboardOperations.listScheduledMessages.method);
    assert.equal(operation.path, AdminDashboardOperations.listScheduledMessages.path);
    assert.equal(operation.auth, true);
    assert.notEqual(operation.adminOnly, true);
    assert.equal(operation.input, ListScheduledMessagesInputSchema);
    assert.equal(operation.input, AdminDashboardOperations.listScheduledMessages.inputSchema);
    assert.equal(operation.outputSchema, ListScheduledMessagesResultSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.listScheduledMessages.outputSchema);
    assert.equal(ListScheduledMessagesResultSchema.shape.scheduledMessages.element, ScheduledMessageResultSchema);
    assert.deepEqual(ListScheduledMessagesInputSchema.parse({ credential: "legacy", queryCanary: true }), {
        credential: "legacy",
        queryCanary: true
    });

    const denied = await executeOperation(operation, { input: { credential: "legacy" } }, ctx, auth);
    assert.equal(denied.status, 401);
    assert.deepEqual(await store.list(), before, "authentication runs before the read and changes nothing");

    const listed = await executeOperation(
        operation,
        { input: { credential: "legacy", queryCanary: true }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data, LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assert.deepEqual(await store.list(), before, "the authenticated GET has no store effect");
    assert.equal(notifications, 0, "the read does not publish a mutation notification");
});

test("single scheduled-message DELETE removes a UUID and returns 404 when it is unknown", async () => {
    const store = new InMemoryScheduledMessageStore({ genId: () => "842b9cf8-4278-4ed1-98d8-c085bdb7874e" });
    const created = await store.create({ chatGuid: "c", text: "later", scheduledFor: 10_000 });
    const operation = buildScheduledOperations({ store }).find(item => item.name === "delete-scheduled-message")!;

    assert.equal(operation.name, AdminDashboardOperations.deleteScheduledMessage.name);
    assert.equal(operation.method, AdminDashboardOperations.deleteScheduledMessage.method);
    assert.equal(operation.path, AdminDashboardOperations.deleteScheduledMessage.path);
    assert.equal(operation.auth, true);
    assert.notEqual(operation.adminOnly, true);
    assert.equal(operation.input, DeleteScheduledMessageInputSchema);
    assert.equal(operation.input, AdminDashboardOperations.deleteScheduledMessage.inputSchema);
    assert.equal(operation.outputSchema, DeleteScheduledMessageResultSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.deleteScheduledMessage.outputSchema);

    const denied = await executeOperation(operation, { input: { id: created.id } }, ctx, auth);
    assert.equal(denied.status, 401);
    assert.ok(await store.get(created.id), "authentication runs before the single-row store effect");

    const removed = await executeOperation(operation, { input: { id: created.id }, credential: "pw" }, ctx, auth);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data, DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE);

    const missing = await executeOperation(operation, { input: { id: created.id }, credential: "pw" }, ctx, auth);
    assert.equal(missing.status, 404);
    assert.match(missing.error?.message ?? "", /no such scheduled message/);
});

test("collection scheduled-message DELETE uses deleteAll and reports its count", async () => {
    const store = new InMemoryScheduledMessageStore();
    const first = await store.create({
        chatGuid: "c",
        text: "",
        scheduledFor: 10_000,
        attachmentName: "first.png",
        attachmentData: "Zmlyc3Q="
    });
    await store.create({ chatGuid: "c", text: "second", scheduledFor: 20_000 });
    const operation = buildScheduledOperations({ store }).find(item => item.name === "delete-scheduled-messages")!;

    assert.equal(operation.name, AdminDashboardOperations.deleteAllScheduledMessages.name);
    assert.equal(operation.method, AdminDashboardOperations.deleteAllScheduledMessages.method);
    assert.equal(operation.path, AdminDashboardOperations.deleteAllScheduledMessages.path);
    assert.equal(operation.auth, true);
    assert.notEqual(operation.adminOnly, true);
    assert.equal(operation.input, DeleteAllScheduledMessagesInputSchema);
    assert.equal(operation.input, AdminDashboardOperations.deleteAllScheduledMessages.inputSchema);
    assert.equal(operation.outputSchema, DeleteAllScheduledMessagesResultSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.deleteAllScheduledMessages.outputSchema);
    assert.deepEqual(DeleteAllScheduledMessagesInputSchema.parse({ credential: "legacy", queryCanary: true }), {
        credential: "legacy",
        queryCanary: true
    });
    const denied = await executeOperation(operation, { input: {} }, ctx, auth);
    assert.equal(denied.status, 401);
    assert.equal((await store.list()).length, 2, "authentication runs before the collection store effect");
    const removed = await executeOperation(
        operation,
        { input: { credential: "legacy", queryCanary: true }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data, DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assert.deepEqual(await store.list(), []);
    assert.equal(
        await claimAttachmentDataForTest(store, first.id),
        undefined,
        "bulk delete removes attachment payloads too"
    );

    const empty = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
    assert.deepEqual(empty.data, { removed: 0 });
});

test("Drizzle deleteAll removes every row and attachment in one collection operation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-scheduled-delete-all-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const attached = await store.create({
            chatGuid: "c",
            text: "",
            scheduledFor: 10_000,
            attachmentName: "photo.png",
            attachmentData: "cGhvdG8="
        });
        await store.create({ chatGuid: "c", text: "second", scheduledFor: 20_000 });

        assert.equal(await store.deleteAll(), 2);
        assert.deepEqual(await store.list(), []);
        assert.equal(await claimAttachmentDataForTest(store, attached.id), undefined);
        assert.equal(await store.deleteAll(), 0);
    } finally {
        database.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

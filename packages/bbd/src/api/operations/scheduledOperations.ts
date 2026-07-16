import { z } from "zod";
import type { ScheduledMessageV1 } from "@bluebubbles/protocol";
import { defineOperation, type Operation } from "../Operation";
import type { CreateScheduledMessage, ScheduledMessageStore, UpdateScheduledMessage } from "../../scheduled/ScheduledMessage";

export interface ScheduledOperationDeps {
    store: ScheduledMessageStore;
}

const ScheduleShape = z
    .object({
        type: z.enum(["once", "recurring"]),
        interval: z.coerce.number().int().positive().optional(),
        intervalType: z.enum(["hourly", "daily", "weekly", "monthly", "yearly"]).optional()
    })
    .optional();

// The dashboard sends a NESTED shape ({ payload: { chatGuid, message, method, ... }, scheduledFor,
// schedule }); API callers may send the FLAT shape ({ chatGuid, text, scheduledFor, ... }). Accept
// both and normalize — the old flat-only schema silently rejected every dashboard create.
const PayloadShape = z
    .object({
        chatGuid: z.string().optional(),
        message: z.string().optional(),
        text: z.string().optional(),
        subject: z.string().optional(),
        method: z.string().optional(),
        effectId: z.string().optional(),
        selectedMessageGuid: z.string().optional(),
        partIndex: z.coerce.number().int().optional()
    })
    .optional();

const RawCreate = z.object({
    payload: PayloadShape,
    chatGuid: z.string().optional(),
    text: z.string().optional(),
    message: z.string().optional(),
    scheduledFor: z.coerce.number().int().positive(),
    schedule: ScheduleShape,
    subject: z.string().optional(),
    method: z.string().optional(),
    effectId: z.string().optional(),
    selectedMessageGuid: z.string().optional(),
    partIndex: z.coerce.number().int().optional()
});

/** Flatten the nested-or-flat create input to the store's CreateScheduledMessage. */
function normalizeCreate(d: z.infer<typeof RawCreate>): CreateScheduledMessage {
    const p = d.payload ?? {};
    const chatGuid = p.chatGuid ?? d.chatGuid;
    const text = p.message ?? p.text ?? d.text ?? d.message;
    if (!chatGuid || !text) {
        throw Object.assign(new Error("chatGuid and text (or payload.chatGuid/message) are required"), { status: 400 });
    }
    const opt = <T>(a: T | undefined, b: T | undefined): T | undefined => (a !== undefined ? a : b);
    return {
        chatGuid,
        text,
        scheduledFor: d.scheduledFor,
        schedule: d.schedule,
        subject: opt(p.subject, d.subject),
        method: opt(p.method, d.method),
        effectId: opt(p.effectId, d.effectId),
        selectedMessageGuid: opt(p.selectedMessageGuid, d.selectedMessageGuid),
        partIndex: opt(p.partIndex, d.partIndex)
    };
}

const UpdateInput = z.object({
    id: z.string().min(1),
    payload: PayloadShape,
    chatGuid: z.string().optional(),
    text: z.string().optional(),
    message: z.string().optional(),
    scheduledFor: z.coerce.number().int().positive().optional(),
    schedule: ScheduleShape,
    subject: z.string().optional(),
    method: z.string().optional(),
    effectId: z.string().optional(),
    selectedMessageGuid: z.string().optional(),
    partIndex: z.coerce.number().int().optional()
});

export function buildScheduledOperations(deps: ScheduledOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "create-scheduled-message",
            method: "POST",
            path: "/api/v1/scheduled-message",
            auth: true,
            input: RawCreate,
            summary: "Schedule a message for a future time (one-time or recurring)",
            handler: (_ctx, input): Promise<ScheduledMessageV1> => deps.store.create(normalizeCreate(input))
        }),
        defineOperation({
            name: "update-scheduled-message",
            method: "PUT",
            path: "/api/v1/scheduled-message/:id",
            auth: true,
            input: UpdateInput,
            summary: "Edit a scheduled message in place",
            handler: async (_ctx, input): Promise<ScheduledMessageV1> => {
                const p = input.payload ?? {};
                const opt = <T>(a: T | undefined, b: T | undefined): T | undefined => (a !== undefined ? a : b);
                const patch: UpdateScheduledMessage = {
                    chatGuid: opt(p.chatGuid, input.chatGuid),
                    text: opt(p.message ?? p.text, input.text ?? input.message),
                    scheduledFor: input.scheduledFor,
                    schedule: input.schedule,
                    subject: opt(p.subject, input.subject),
                    method: opt(p.method, input.method),
                    effectId: opt(p.effectId, input.effectId),
                    selectedMessageGuid: opt(p.selectedMessageGuid, input.selectedMessageGuid),
                    partIndex: opt(p.partIndex, input.partIndex)
                };
                const updated = await deps.store.update(input.id, patch);
                if (!updated) throw Object.assign(new Error("no such scheduled message"), { status: 404 });
                return updated;
            }
        }),
        defineOperation({
            name: "list-scheduled-messages",
            method: "GET",
            path: "/api/v1/scheduled-message",
            auth: true,
            input: z.object({}).passthrough(),
            summary: "List scheduled messages",
            handler: async (): Promise<{ scheduledMessages: ScheduledMessageV1[] }> => ({
                scheduledMessages: await deps.store.list()
            })
        }),
        defineOperation({
            name: "delete-scheduled-message",
            method: "DELETE",
            path: "/api/v1/scheduled-message/:id",
            auth: true,
            input: z.object({ id: z.string().min(1) }),
            summary: "Delete a scheduled message",
            handler: async (_ctx, input) => ({ removed: await deps.store.delete(input.id) })
        })
    ];
}

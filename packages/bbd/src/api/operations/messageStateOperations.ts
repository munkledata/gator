import { z } from "zod";
import { MESSAGE_STATE_CURSOR_MAX_LENGTH, MESSAGE_STATE_PAGE_LIMIT } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { repairSnapshotOwnerKey } from "./recoveryOperations";
import type { MessageStateStore } from "../../data/config-db/MessageStateStore";

export const MessageStateSequence = z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) <= 9223372036854775807n);
export const MessageStateIdentity = z.string().min(1).max(8192).refine(value => Buffer.byteLength(value, "utf8") <= 8192);
const Context = { version: z.literal(1), provider: z.literal("imessage") };
const EventIdentity = { sequence: MessageStateSequence, guid: MessageStateIdentity, chatGuid: MessageStateIdentity.nullable() };
const Event = z.discriminatedUnion("kind", [
    z.object({ ...EventIdentity, kind: z.literal("deleted"), dateDeleted: z.number().finite().nonnegative() }).strict(),
    z.object({ ...EventIdentity, kind: z.literal("restored"), dateDeleted: z.null() }).strict()
]);

export const MESSAGE_STATE_ERRORS = [
    { status: 400, type: "message_state_invalid_cursor", retryable: false,
        description: "The synchronization cursor is malformed or unauthenticated.",
        fallbackMessage: "message state cursor is invalid" },
    { status: 409, type: "repair_required", retryable: false,
        description: "The checkpoint cannot resume this provider history; run provider-scoped repair.",
        fallbackMessage: "message state requires provider-scoped repair" },
    { status: 503, type: "message_state_unavailable", retryable: true,
        description: "The source or durable synchronization authority is unavailable.",
        fallbackMessage: "message state is unavailable" }
] as const satisfies readonly OperationErrorContract[];

export interface MessageStateOperationDeps {
    store: MessageStateStore;
    /** Rechecks source identity and observes changes before the store can issue a cursor. */
    observe(): void;
}

export function buildMessageStateOperations(deps: MessageStateOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "sync-message-state", method: "POST", path: "/api/v1/sync/message-state",
            auth: true, restOnly: true, rejectHttpQuery: true, deviceScopes: ["messages:read"],
            input: z.object({ ...Context, cursor: z.string().min(1).max(MESSAGE_STATE_CURSOR_MAX_LENGTH).optional() }).strict(),
            outputSchema: z.object({
                ...Context, providerEpoch: z.string().uuid(), ledgerEpoch: z.string().uuid(),
                events: z.array(Event).max(MESSAGE_STATE_PAGE_LIMIT),
                cursor: z.string().min(1).max(MESSAGE_STATE_CURSOR_MAX_LENGTH), hasMore: z.boolean(),
                sequence: MessageStateSequence, boundary: MessageStateSequence, prunedThrough: MessageStateSequence
            }).strict(),
            errors: MESSAGE_STATE_ERRORS,
            summary: "Read ordered provider deletion and restoration transitions",
            handler: (context, input) => {
                deps.observe();
                return deps.store.readPage(repairSnapshotOwnerKey(context.principal), input.cursor ?? null);
            }
        }),
        defineContractOperation({
            name: "prune-message-state", method: "POST", path: "/api/v1/admin/sync/message-state/prune",
            auth: true, adminOnly: true, restOnly: true, rejectHttpQuery: true,
            input: z.object({
                ...Context, ledgerEpoch: z.string().uuid(), providerEpoch: z.string().uuid(),
                expectedHead: MessageStateSequence, through: MessageStateSequence, maxRows: z.number().int().min(1).max(500).default(500)
            }).strict(),
            outputSchema: z.object({ prunedThrough: MessageStateSequence, removed: z.number().int().min(0).max(500) }).strict(),
            errors: MESSAGE_STATE_ERRORS,
            summary: "Explicitly prune a bounded event prefix; older checkpoints require repair",
            handler: (_context, input) => {
                deps.observe();
                return deps.store.pruneThrough(BigInt(input.through), input.maxRows, {
                    ledgerEpoch: input.ledgerEpoch, providerEpoch: input.providerEpoch, head: input.expectedHead
                });
            }
        })
    ];
}

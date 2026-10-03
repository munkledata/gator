import { z } from "zod";
import {
    REPAIR_SNAPSHOT_HEADER,
    MESSAGE_STATE_CURSOR_MAX_LENGTH,
    type ProviderRepairRequestV2,
    type ProviderRepairResultV2,
    type RepairSnapshotRequestV1,
    type RepairSnapshotResultV1
} from "@bluebubbles/protocol";
import type { AuthPrincipal } from "../authPrincipal";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import {
    REPAIR_SNAPSHOT_CAPACITY_MESSAGE,
    REPAIR_SNAPSHOT_CHANGED_MESSAGE,
    REPAIR_SNAPSHOT_INVALID_MESSAGE,
    REPAIR_SNAPSHOT_RCS_MESSAGE,
    REPAIR_SNAPSHOT_UNBOUND_MESSAGE,
    REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE,
    type RepairSnapshotFence
} from "../../recovery/RepairSnapshotFence";

export { REPAIR_SNAPSHOT_HEADER };

const Token = z.string().uuid();
const LegacyRepairSnapshotInput = z.discriminatedUnion("action", [
    z.object({ action: z.literal("begin") }).strict(),
    z.object({ action: z.literal("finish"), token: Token }).strict(),
    z.object({ action: z.literal("cancel"), token: Token }).strict()
]);
const LegacyRepairSnapshotResult = z.discriminatedUnion("action", [
    z
        .object({
            version: z.literal(1),
            action: z.literal("begin"),
            token: Token,
            expiresAt: z.number().int().positive()
        })
        .strict(),
    z.object({ version: z.literal(1), action: z.literal("finish"), stable: z.literal(true) }).strict(),
    z.object({ version: z.literal(1), action: z.literal("cancel"), cancelled: z.boolean() }).strict()
]);

const ProviderRequestIdentity = { version: z.literal(2), provider: z.literal("imessage") };
const ProviderResultIdentity = {
    ...ProviderRequestIdentity,
    providerEpoch: z.string().uuid(), ledgerEpoch: z.string().uuid(),
    checkpoint: z.string().min(1).max(MESSAGE_STATE_CURSOR_MAX_LENGTH),
    sequence: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/)
};
const RepairSnapshotInput: z.ZodType<RepairSnapshotRequestV1 | ProviderRepairRequestV2> = z.union([
    LegacyRepairSnapshotInput,
    z.discriminatedUnion("action", [
        z.object({ ...ProviderRequestIdentity, action: z.literal("begin") }).strict(),
        z.object({ ...ProviderRequestIdentity, action: z.literal("finish"), token: Token }).strict(),
        z.object({ ...ProviderRequestIdentity, action: z.literal("cancel"), token: Token }).strict()
    ])
]);
const RepairSnapshotResult: z.ZodType<RepairSnapshotResultV1 | ProviderRepairResultV2> = z.union([
    LegacyRepairSnapshotResult,
    z.discriminatedUnion("action", [
        z.object({ ...ProviderResultIdentity, action: z.literal("begin"), token: Token, expiresAt: z.number().int().positive() }).strict(),
        z.object({ ...ProviderResultIdentity, action: z.literal("finish"), stable: z.literal(true) }).strict(),
        z.object({ ...ProviderRequestIdentity, action: z.literal("cancel"), cancelled: z.boolean() }).strict()
    ])
]);

export function repairSnapshotOwnerKey(principal: AuthPrincipal | undefined): string {
    if (principal?.kind === "device") {
        return `device:${principal.credentialId}:${principal.deviceId}`;
    }
    return principal?.kind ?? "authenticated";
}

const RepairSnapshotPageErrors = [
    {
        status: 409,
        type: "repair_snapshot_changed",
        description: "The server changed during the token-bound repair crawl.",
        retryable: false,
        exampleMessage: REPAIR_SNAPSHOT_CHANGED_MESSAGE
    },
    {
        status: 409,
        type: "repair_snapshot_invalid",
        description: "The repair proof token is unknown, expired, or belongs to another caller.",
        retryable: false,
        exampleMessage: REPAIR_SNAPSHOT_INVALID_MESSAGE
    },
    {
        status: 409,
        type: "repair_snapshot_rcs_active",
        description: "RCS currently has no complete mutation stamp for an atomic repair crawl.",
        retryable: false,
        exampleMessage: REPAIR_SNAPSHOT_RCS_MESSAGE
    },
    {
        status: 503,
        type: "repair_snapshot_unavailable",
        description: "The Apple Messages database cannot currently provide repair authority.",
        retryable: false,
        exampleMessage: REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE
    }
] as const satisfies readonly OperationErrorContract[];

const REPAIR_SNAPSHOT_PAGE_OPERATIONS = new Set(["get-chats", "get-chat-messages", "get-deleted-messages"]);

/** Require and account for an opaque repair token whenever a read arrives with that HTTP header. */
export function withRepairSnapshotPageFence(operations: readonly Operation[], fence: RepairSnapshotFence): Operation[] {
    return operations.map(operation => {
        if (!REPAIR_SNAPSHOT_PAGE_OPERATIONS.has(operation.name)) return operation;
        return {
            ...operation,
            requestHeaders: [
                ...(operation.requestHeaders ?? []),
                {
                    name: REPAIR_SNAPSHOT_HEADER,
                    required: false,
                    description: "Opaque repair snapshot UUID binding this page to an unchanged crawl.",
                    schema: Token
                }
            ],
            successHeaders: [
                ...(operation.successHeaders ?? []),
                {
                    name: REPAIR_SNAPSHOT_HEADER,
                    description: "Exact repair snapshot UUID echoed only when a token-bound page succeeds.",
                    schema: Token
                }
            ],
            errors: [...(operation.errors ?? []), ...RepairSnapshotPageErrors],
            handler: async (context, input) => {
                const token = context.repairSnapshotToken;
                if (token === undefined) return operation.handler(context, input);

                const owner = repairSnapshotOwnerKey(context.principal);
                const provider = fence.providerForPage(owner, token);
                const completePage = fence.preparePage(owner, token);
                try {
                    const output = await operation.handler({ ...context, repairSnapshotProvider: provider }, input);
                    const acknowledge = () => {
                        completePage();
                        try {
                            context.acknowledgeRepairSnapshotPage?.(token);
                        } catch (error) {
                            fence.cancel(owner, token);
                            throw error;
                        }
                    };
                    if (context.completeRepairSnapshotPageOnSuccess && context.cancelRepairSnapshotPageOnFailure) {
                        context.completeRepairSnapshotPageOnSuccess(acknowledge);
                        context.cancelRepairSnapshotPageOnFailure(() => {
                            fence.cancel(owner, token);
                        });
                    } else {
                        // Focused direct callers do not own the shared executor's validation hook.
                        acknowledge();
                    }
                    return output;
                } catch (error) {
                    fence.cancel(owner, token);
                    throw error;
                }
            }
        };
    });
}

/** Authenticated begin/finish fence for destructive full-repair absence reconciliation. */
export function buildRecoveryOperations(fence: RepairSnapshotFence): Operation[] {
    return [
        defineContractOperation({
            name: "repair-snapshot",
            method: "POST",
            path: "/api/v1/sync/repair-snapshot",
            auth: true,
            restOnly: true,
            input: RepairSnapshotInput,
            outputSchema: RepairSnapshotResult,
            errors: [
                {
                    status: 409,
                    type: "repair_snapshot_changed",
                    description: "The server changed during the repair crawl.",
                    retryable: false,
                    exampleMessage: REPAIR_SNAPSHOT_CHANGED_MESSAGE
                },
                {
                    status: 409,
                    type: "repair_snapshot_invalid",
                    description: "The repair proof token is unknown, expired, or already consumed.",
                    retryable: false,
                    exampleMessage: REPAIR_SNAPSHOT_INVALID_MESSAGE
                },
                {
                    status: 409,
                    type: "repair_snapshot_unbound",
                    description: "No token-bound chat or message page was observed for this proof.",
                    retryable: false,
                    exampleMessage: REPAIR_SNAPSHOT_UNBOUND_MESSAGE
                },
                {
                    status: 409,
                    type: "repair_snapshot_rcs_active",
                    description: "RCS currently has no complete mutation stamp for an atomic repair crawl.",
                    retryable: false,
                    exampleMessage: REPAIR_SNAPSHOT_RCS_MESSAGE
                },
                {
                    status: 503,
                    type: "repair_snapshot_unavailable",
                    description: "The Apple Messages database cannot currently provide repair authority.",
                    retryable: false,
                    exampleMessage: REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE
                },
                {
                    status: 503,
                    type: "repair_snapshot_capacity",
                    description: "The bounded in-memory repair proof capacity is occupied.",
                    retryable: true,
                    exampleMessage: REPAIR_SNAPSHOT_CAPACITY_MESSAGE
                }
            ],
            summary: "Begin, verify, or cancel an unchanged repair read-source lease",
            handler: (context, input) => {
                const owner = repairSnapshotOwnerKey(context.principal);
                if ("version" in input && input.version === 2) {
                    if (input.action === "begin") return fence.beginProvider(owner);
                    if (input.action === "finish") return fence.finishProvider(owner, input.token);
                    return {
                        version: 2 as const, action: "cancel" as const, provider: "imessage" as const,
                        cancelled: fence.cancel(owner, input.token)
                    };
                }
                if (input.action === "begin") {
                    return { version: 1 as const, action: "begin" as const, ...fence.begin(owner) };
                }
                if (input.action === "finish") {
                    fence.finish(owner, input.token);
                    return { version: 1 as const, action: "finish" as const, stable: true as const };
                }
                return {
                    version: 1 as const,
                    action: "cancel" as const,
                    cancelled: fence.cancel(owner, input.token)
                };
            }
        })
    ];
}

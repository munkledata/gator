import { z } from "zod";
import { defineContractOperation, type Operation } from "../Operation";
import type { MessageSender } from "../../messaging/MessageSender";

const AvailabilityResultSchema = z.object({ available: z.boolean() }).strict();

export interface HandleOperationDeps {
    sender: MessageSender;
}

/**
 * Retained compatibility query for an IDS lookup that only the retired Private API helper could
 * answer. The current product keeps the route so older clients fail clearly; it cannot report a
 * helper-backed reachability result.
 */
export function buildHandleOperations(deps: HandleOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "check-imessage-availability",
            method: "GET",
            path: "/api/v1/handle/availability/imessage",
            auth: true,
            input: z.object({ address: z.string().min(1) }),
            outputSchema: AvailabilityResultSchema,
            summary: "Retired/unavailable: iMessage reachability lookup requires the Private API helper",
            handler: async (_ctx, input) => ({
                available: await deps.sender.checkIMessageAvailability(input.address)
            })
        })
    ];
}

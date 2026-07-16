import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { MessageSender } from "../../messaging/MessageSender";

export interface HandleOperationDeps {
    sender: MessageSender;
}

/**
 * Handle-centric queries that need the injected helper (not chat.db). Today that's the
 * iMessage availability check the mobile client runs while composing a new chat:
 * "is this address reachable over iMessage?" — an IDS query only the Private API can answer.
 */
export function buildHandleOperations(deps: HandleOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "check-imessage-availability",
            method: "GET",
            path: "/api/v1/handle/availability/imessage",
            auth: true,
            input: z.object({ address: z.string().min(1) }),
            summary: "Check whether an address is reachable over iMessage (Private API)",
            handler: async (_ctx, input) => ({
                available: await deps.sender.checkIMessageAvailability(input.address)
            })
        })
    ];
}

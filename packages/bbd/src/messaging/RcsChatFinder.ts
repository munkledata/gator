import type { MessagingGatewayDependencies, MessagingMutationResult } from "./MessagingGateway";
import { isRcsProviderEpoch } from "../rcs/rcsProviderIdentity";
import { rcsSendErrorCode } from "../rcs/RcsSender";
import type { RcsSidecarConversation } from "../rcs/rcsTypes";

export type RcsChatFinderDependencies = Pick<
    MessagingGatewayDependencies,
    "rcsTransport" | "rcsEnabled" | "rcsReady" | "rcsProviderEpoch" | "cacheRcsConversation"
>;

export type RcsChatFinderResult =
    | { kind: "found"; conversation: RcsSidecarConversation; providerEpoch: string }
    | Extract<MessagingMutationResult, { kind: "unavailable" }>;

export interface RcsChatFinder {
    /**
     * Google's get-or-create for one address, with no message sent: an existing one-to-one
     * conversation comes back as it is, otherwise Google makes an empty one. `providerEpoch` is the
     * pairing the caller believes is current; any other pairing is refused before Google is asked.
     */
    findOrCreate(address: string, providerEpoch: string): Promise<RcsChatFinderResult>;
}

/**
 * The same admission and epoch checks as the gateway's RCS new-chat (MessagingGateway.admitRcs),
 * kept beside the gateway so the find step never sends. Nothing here writes to Google beyond the
 * get-or-create itself.
 */
export function createRcsChatFinder(deps: RcsChatFinderDependencies): RcsChatFinder {
    return {
        async findOrCreate(address, providerEpoch) {
            if (!deps.rcsEnabled()) return { kind: "unavailable", reason: "rcs-disabled-or-unwired" };
            const transport = deps.rcsTransport();
            if (!transport) return { kind: "unavailable", reason: "rcs-disabled-or-unwired" };
            if (!deps.rcsReady()) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            const activeEpoch = deps.rcsProviderEpoch();
            if (!isRcsProviderEpoch(activeEpoch) || activeEpoch !== providerEpoch) {
                return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            }
            const admission = transport.captureAdmission();
            if (!admission) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
            const assertReady = (): void =>
                admission.assertReady(
                    deps.rcsEnabled() && deps.rcsReady() && deps.rcsProviderEpoch() === providerEpoch
                );
            let conversation: RcsSidecarConversation;
            try {
                assertReady();
                conversation = await transport.getOrCreateConversation(address, providerEpoch);
                assertReady();
            } catch (error) {
                // A bridge stop, an unreachable sidecar or a timeout (503/504). The find step sends
                // nothing, so each of these is safe to retry and answers like a refused admission.
                const code = rcsSendErrorCode(error);
                if (code === 503 || code === 504) return { kind: "unavailable", reason: "rcs-bridge-unavailable" };
                throw error;
            }
            if (conversation.providerEpoch !== providerEpoch) {
                throw new Error("RCS conversation belongs to an inactive provider epoch");
            }
            // A one-address request that comes back as a group is not the chat that was asked for.
            if (conversation.isGroup) throw new Error("RCS find-or-create returned a group conversation");
            deps.cacheRcsConversation?.(conversation);
            return { kind: "found", conversation, providerEpoch };
        }
    };
}

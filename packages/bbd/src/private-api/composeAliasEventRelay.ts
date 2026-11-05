import type { RaiseAlert } from "../api/alertMonitor";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { IMessageAliasEventSource } from "./IMessageAliasEventSource";

/** The live event name the app already handles (it shows "… has been deregistered"). */
export const IMESSAGE_ALIASES_REMOVED_EVENT = "imessage-aliases-removed";

export interface AliasEventRelayOptions {
    aliasEvents: Pick<IMessageAliasEventSource, "onAliasesRemoved">;
    /** The phones' account-health channel ("server:read" sockets), as for the RCS bridge alerts. */
    emitToPhones: (event: string, data: unknown) => void;
    pushAliasesRemoved: (aliases: readonly string[]) => Promise<void>;
    raiseAlert: RaiseAlert;
    logger: Logger;
}

/** The dashboard alert. The addresses are the owner's own, shown only on the password-protected dashboard. */
export function aliasesRemovedAlertText(aliases: readonly string[]): string {
    const them = aliases.length === 1 ? "it" : "them";
    return (
        `Apple deregistered ${aliases.join(", ")} from iMessage on this Mac, so messages sent to ${them} ` +
        "may not arrive here. Check Messages → Settings → iMessage on the Mac."
    );
}

/**
 * When Apple deregisters iMessage addresses on this Mac, tell the phones (live event and a
 * high-priority push) and add a dashboard alert. The log line counts the addresses and never names
 * them.
 */
export function composeAliasEventRelay(options: AliasEventRelayOptions): void {
    options.aliasEvents.onAliasesRemoved(aliases => {
        options.logger.warn(`imessage: Apple deregistered iMessage addresses on this Mac; count=${aliases.length}`);
        options.emitToPhones(IMESSAGE_ALIASES_REMOVED_EVENT, { aliases });
        options.raiseAlert("error", aliasesRemovedAlertText(aliases));
        return options
            .pushAliasesRemoved(aliases)
            .catch(error =>
                options.logger.error(
                    `backend: push fanout (${IMESSAGE_ALIASES_REMOVED_EVENT}) failed; ${formatSafeErrorMetadata(error)}`
                )
            );
    });
}

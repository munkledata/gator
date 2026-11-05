import type { RaiseAlert } from "../api/alertMonitor";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { IMessageAliasEventSource } from "./IMessageAliasEventSource";

/** The live event name the app already handles (it shows "… has been deregistered"). */
export const IMESSAGE_ALIASES_REMOVED_EVENT = "imessage-aliases-removed";
/** Messages can post the same account change more than once; the same list again within this is skipped. */
export const IMESSAGE_ALIASES_REMOVED_REPEAT_WINDOW_MS = 60 * 60 * 1_000;

export interface AliasEventRelayOptions {
    aliasEvents: Pick<IMessageAliasEventSource, "onAliasesRemoved">;
    /** The phones' account-health channel ("server:read" sockets), as for the RCS bridge alerts. */
    emitToPhones: (event: string, data: unknown) => void;
    pushAliasesRemoved: (aliases: readonly string[]) => Promise<void>;
    raiseAlert: RaiseAlert;
    logger: Logger;
    now?: () => number;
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
 * high-priority push) and add a dashboard alert. Each of the three runs on its own, so one failing
 * never stops the others. The same list again within an hour is skipped. The log line counts the
 * addresses and never names them.
 */
export function composeAliasEventRelay(options: AliasEventRelayOptions): void {
    const now = options.now ?? Date.now;
    let last: { key: string; at: number } | null = null;
    const guarded = (step: string, run: () => void): void => {
        try {
            run();
        } catch (error) {
            options.logger.error(`imessage: alias relay step failed; step=${step}; ${formatSafeErrorMetadata(error)}`);
        }
    };
    options.aliasEvents.onAliasesRemoved(aliases => {
        const at = now();
        const key = [...aliases].sort().join("\n");
        if (last && last.key === key && at - last.at < IMESSAGE_ALIASES_REMOVED_REPEAT_WINDOW_MS) return;
        last = { key, at };
        options.logger.warn(`imessage: Apple deregistered iMessage addresses on this Mac; count=${aliases.length}`);
        guarded("phones", () => options.emitToPhones(IMESSAGE_ALIASES_REMOVED_EVENT, { aliases }));
        guarded("alert", () => options.raiseAlert("error", aliasesRemovedAlertText(aliases)));
        return Promise.resolve()
            .then(() => options.pushAliasesRemoved(aliases))
            .catch(error =>
                options.logger.error(
                    `backend: push fanout (${IMESSAGE_ALIASES_REMOVED_EVENT}) failed; ${formatSafeErrorMetadata(error)}`
                )
            );
    });
}

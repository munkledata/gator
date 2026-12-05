import { AdminDashboardEvents } from "@bluebubbles/admin-contract";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { AlertCondition, type AlertText, type RaiseAlert } from "./alertMonitor";
import type { Operation } from "./Operation";
import { buildAlertOperations, InMemoryAlertStore } from "./operations/alertOperations";

export const PUSH_CREDENTIALS_REFUSED_ALERT: AlertText = {
    type: "error",
    value:
        "Google is refusing this server's push notifications, so phones are not getting them. Check the " +
        "Firebase setup on the Notifications page: the service account, and that it belongs to the same " +
        "Firebase project as the phone app."
};
export const PUSH_CREDENTIALS_ACCEPTED_ALERT: AlertText = {
    type: "info",
    value: "Google is accepting this server's push notifications again."
};

export const RCS_SYNC_FAILING_ALERT_AFTER_MS = 30 * 60 * 1_000;
export const RCS_SYNC_FAILING_ALERT: AlertText = {
    type: "warn",
    value:
        "Gator has not been able to read conversations from Google Messages for 30 minutes. Sending " +
        "may still work, but sent and received RCS messages are not syncing. Check the Google Messages " +
        "(RCS) page and bbd.log for 'rcs-reconcile: inbox discovery failed'."
};
export const RCS_SYNC_RECOVERED_ALERT: AlertText = {
    type: "info",
    value: "Gator is reading conversations from Google Messages again."
};

export interface AlertsCompositionOptions {
    /** Dashboard-only broadcast; production sends it only to the dashboard's own socket. */
    emitToDashboard?: (event: string, data: unknown) => void;
    logger?: Logger;
    now?: () => number;
}

export interface AlertsComposition {
    operations: Operation[];
    /** Record one alert and show it on an open dashboard. */
    raise: RaiseAlert;
    /**
     * Report what Google said about this server's pushes: true when it refused them for a setup
     * reason (see isFcmCredentialRefusal), false when one got through. One alert when refusals start,
     * one when a push gets through again.
     */
    reportPushCredentials(refused: boolean): void;
    /**
     * Report each attempt to list the phone's RCS inbox. One alert once the attempts have failed
     * for RCS_SYNC_FAILING_ALERT_AFTER_MS without a success, and one when a list works again.
     */
    reportRcsSync(ok: boolean): void;
}

/** Own the daemon's process-local dashboard alerts, their API surface and their live event. */
export function composeAlerts(options: AlertsCompositionOptions = {}): AlertsComposition {
    const store = new InMemoryAlertStore([], { now: options.now });

    const raise: RaiseAlert = (type, value) => {
        const alert = store.add(type, value);
        if (!options.emitToDashboard) return;
        try {
            options.emitToDashboard(AdminDashboardEvents.newAlert.name, alert);
        } catch (error) {
            // The alert is stored; an open dashboard still sees it on its next refresh.
            options.logger?.warn(`alerts: live alert event failed; ${formatSafeErrorMetadata(error)}`);
        }
    };
    const pushCredentials = new AlertCondition(raise, PUSH_CREDENTIALS_REFUSED_ALERT, PUSH_CREDENTIALS_ACCEPTED_ALERT);
    const rcsSync = new AlertCondition(raise, RCS_SYNC_FAILING_ALERT, RCS_SYNC_RECOVERED_ALERT);
    const now = options.now ?? Date.now;
    let rcsSyncFailingSince: number | null = null;

    return {
        operations: buildAlertOperations({ store }),
        raise,
        reportPushCredentials: refused => pushCredentials.set(refused),
        reportRcsSync: ok => {
            if (ok) {
                rcsSyncFailingSince = null;
                rcsSync.set(false);
                return;
            }
            rcsSyncFailingSince ??= now();
            if (now() - rcsSyncFailingSince >= RCS_SYNC_FAILING_ALERT_AFTER_MS) rcsSync.set(true);
        }
    };
}

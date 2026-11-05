import { AdminDashboardEvents } from "@bluebubbles/admin-contract";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { AlertCondition, type AlertText, type RaiseAlert } from "./alertMonitor";
import type { Operation } from "./Operation";
import { buildAlertOperations, InMemoryAlertStore } from "./operations/alertOperations";

export const PUSH_CREDENTIALS_REFUSED_ALERT: AlertText = {
    type: "error",
    value:
        "Google refused this server's push credentials, so phones are not getting push notifications. " +
        "Check the Firebase setup on the Notifications page."
};
export const PUSH_CREDENTIALS_ACCEPTED_ALERT: AlertText = {
    type: "info",
    value: "Google accepted this server's push credentials again; push notifications are being delivered."
};

export interface AlertsCompositionOptions {
    /** Dashboard broadcast; scoped phone sockets never receive it. */
    emitToDashboard?: (event: string, data: unknown) => void;
    logger?: Logger;
    now?: () => number;
}

export interface AlertsComposition {
    operations: Operation[];
    /** Record one alert and show it on an open dashboard; the same alert within an hour is skipped. */
    raise: RaiseAlert;
    /**
     * Report what Google said about the FCM credentials on a push: true when it refused them, false
     * when it accepted them. One alert when refusals start, one when a push gets through again.
     */
    reportPushCredentials(refused: boolean): void;
}

/** Own the daemon's process-local dashboard alerts, their API surface and their live event. */
export function composeAlerts(options: AlertsCompositionOptions = {}): AlertsComposition {
    const store = new InMemoryAlertStore([], { now: options.now });

    const raise: RaiseAlert = (type, value) => {
        const alert = store.add(type, value);
        if (!alert || !options.emitToDashboard) return;
        try {
            options.emitToDashboard(AdminDashboardEvents.newAlert.name, alert);
        } catch (error) {
            // The alert is stored; an open dashboard still sees it on its next refresh.
            options.logger?.warn(`alerts: live alert event failed; ${formatSafeErrorMetadata(error)}`);
        }
    };
    const pushCredentials = new AlertCondition(raise, PUSH_CREDENTIALS_REFUSED_ALERT, PUSH_CREDENTIALS_ACCEPTED_ALERT);

    return {
        operations: buildAlertOperations({ store }),
        raise,
        reportPushCredentials: refused => pushCredentials.set(refused)
    };
}

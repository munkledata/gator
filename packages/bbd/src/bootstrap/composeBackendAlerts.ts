import type { AuthenticatedSocketHub } from "../api/composeAuthenticatedSocketHub";
import { composeAlertMonitor } from "../api/alertMonitor";
import type { AlertsComposition } from "../api/composeAlerts";
import type { EventBus } from "../core/bus";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { DomainEvents } from "../events";
import type { NotificationsComposition } from "../notifications/composeNotifications";
import { composeAliasEventRelay } from "../private-api/composeAliasEventRelay";
import type { PrivateApiRuntimeComposition } from "../private-api/composePrivateApiRuntime";

export interface BackendAlertsOptions {
    alerts: Pick<AlertsComposition, "raise">;
    privateApi: Pick<PrivateApiRuntimeComposition, "imessageAvailabilityStatus" | "imessageAliasEvents">;
    /** The chat.db read path's bus: every new chat.db message restarts the 24-hour quiet clock. */
    domainBus: Pick<EventBus<DomainEvents>, "on">;
    emitToDeviceScopes: AuthenticatedSocketHub["emitToDeviceScopes"];
    notifications: Pick<NotificationsComposition, "pushAliasesRemoved">;
    logger: Logger;
    /** Test seams; production uses the clock and a one-minute check. */
    now?: () => number;
    monitorIntervalMs?: number;
}

export interface BackendAlertsComposition {
    /** The monitor's timer; supervised like any other service. */
    monitorService: Service;
}

/**
 * Wire the dashboard alerts that watch for silent failures: the Messages helper staying
 * disconnected, chat.db getting no new message for a day, and Apple deregistering an iMessage
 * address (also sent to the phones). Refused push credentials reach the alerts through
 * Notifications instead.
 */
export function composeBackendAlerts(options: BackendAlertsOptions): BackendAlertsComposition {
    const monitor = composeAlertMonitor({
        raise: options.alerts.raise,
        messagesHelperStatus: () => options.privateApi.imessageAvailabilityStatus(),
        logger: options.logger,
        now: options.now,
        intervalMs: options.monitorIntervalMs
    });
    options.domainBus.on("new-message", () => monitor.noteChatDbMessage());
    composeAliasEventRelay({
        aliasEvents: options.privateApi.imessageAliasEvents,
        emitToPhones: (event, data) => options.emitToDeviceScopes(["server:read"], event, data),
        pushAliasesRemoved: options.notifications.pushAliasesRemoved,
        raiseAlert: options.alerts.raise,
        logger: options.logger
    });
    return { monitorService: monitor.service };
}

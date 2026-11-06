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

// The alert text is capped at 16 KiB (AdminAlertSchema). The shell sends a handful of short names;
// these bounds only keep a hand-set variable from failing startup.
const NATIVE_INTEGRITY_REJECTIONS_MAX = 16;
const NATIVE_INTEGRITY_REJECTION_NAME_MAX = 200;

/**
 * The shell's BBD_NATIVE_INTEGRITY_REJECTED handoff: the bundled native payloads it refused to load
 * before forking this daemon, as `name (CODE)` entries separated by commas. Absent or blank means
 * every payload verified.
 */
export function parseNativeIntegrityRejections(value: string | undefined): string[] {
    if (!value) return [];
    const names = value
        .split(",")
        .map(name => name.trim().slice(0, NATIVE_INTEGRITY_REJECTION_NAME_MAX))
        .filter(name => name.length > 0);
    return [...new Set(names)].slice(0, NATIVE_INTEGRITY_REJECTIONS_MAX);
}

/** The dashboard alert: bundled payload names with their reason codes, never paths. */
export function nativeIntegrityRejectedAlertText(payloads: readonly string[]): string {
    return (
        "A bundled native component failed its integrity check and was not loaded: " +
        `${payloads.join(", ")}. Reinstall Gator.`
    );
}

export interface BackendAlertsOptions {
    alerts: Pick<AlertsComposition, "raise">;
    privateApi: Pick<PrivateApiRuntimeComposition, "imessageAvailabilityStatus" | "imessageAliasEvents">;
    /** The chat.db read path's bus: every new chat.db message restarts the 24-hour quiet clock. */
    domainBus: Pick<EventBus<DomainEvents>, "on">;
    emitToDeviceScopes: AuthenticatedSocketHub["emitToDeviceScopes"];
    notifications: Pick<NotificationsComposition, "pushAliasesRemoved">;
    /** From parseNativeIntegrityRejections: what the shell refused to load before this fork. */
    nativeIntegrityRejections: readonly string[];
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
 * disconnected, chat.db getting no new message for a day, Apple deregistering an iMessage
 * address (also sent to the phones), and a bundled native payload the shell refused to load
 * before this fork (said once per daemon start). Refused push credentials reach the alerts
 * through Notifications instead.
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
    // The shell checked the bundled native payloads against its manifest and skipped any that
    // failed; until now only its startup error log said so. Alerts are process-local and start
    // empty, so raising here is once per daemon start and cannot repeat an unread one.
    if (options.nativeIntegrityRejections.length > 0) {
        options.logger.warn(
            `alerts: the shell refused bundled native payloads; payloads=${options.nativeIntegrityRejections.join(" | ")}`
        );
        options.alerts.raise("error", nativeIntegrityRejectedAlertText(options.nativeIntegrityRejections));
    }
    return { monitorService: monitor.service };
}

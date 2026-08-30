import { Daemon } from "./daemon";
import type { EventBusDrainOptions, EventBusDrainResult } from "../core/bus";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { HostPlatform } from "../host-platform/electron-adapter";

const CONFIG_EVENT_DRAIN_TIMEOUT_MS = 5_000;
const BACKEND_RETAINED_LOG_COUNT_MAX = 10_000;
const BACKEND_RETAINED_LOG_TIMEOUT_MS_MAX = 60_000;
const CONFIG_EVENT_DRAIN_STATUS_LOG_LABELS = {
    "timed-out": "timed-out",
    cancelled: "cancelled"
} as const;

interface ConfigEventQuiescer {
    clear(): void;
    drain(options: EventBusDrainOptions): Promise<EventBusDrainResult>;
}

export interface BackendDaemonCompositionOptions {
    services: readonly Service[];
    hostPlatform: HostPlatform;
    logger: Logger;
    configEvents: ConfigEventQuiescer;
    beginNotificationStop: () => Promise<void>;
    /** Revoke every externally reachable HTTP/Socket listener before dependent teardown. */
    beginExternalAdmissionStop: () => Promise<void>;
    revokeScheduledMessageTick: () => void;
    attachHealth: (health: () => ReturnType<Daemon["health"]>) => void;
}

export interface BackendDaemonComposition {
    daemon: Daemon;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    stopStrict: () => Promise<void>;
}

/** Owns the central daemon and the cross-service admission barrier around its ordered services. */
export function composeBackendDaemon(
    options: BackendDaemonCompositionOptions
): BackendDaemonComposition {
    const quiesceConfigEvents = async (): Promise<void> => {
        let incomplete = false;
        let externalAdmissionStopping = Promise.resolve();
        try {
            // Listener stop calls revoke admission synchronously, but their drain promises may
            // depend on notification work already admitted by an HTTP handler.
            externalAdmissionStopping = options.beginExternalAdmissionStop();
        } catch {
            incomplete = true;
        }
        // Revoke the test-only manual Scheduler seam at the daemon-wide shutdown boundary, before
        // reverse service teardown can close any store or dispatch dependency.
        try {
            options.revokeScheduledMessageTick();
        } catch {
            incomplete = true;
        }
        // Abort and drain push work while listener draining proceeds. Awaiting listener close first
        // would deadlock when an admitted HTTP handler is itself waiting on an FCM request.
        let notificationStopping = Promise.resolve();
        try {
            notificationStopping = options.beginNotificationStop();
        } catch {
            incomplete = true;
        }
        const admissionOutcomes = await Promise.allSettled([
            externalAdmissionStopping,
            notificationStopping
        ]);
        if (admissionOutcomes.some(outcome => outcome.status === "rejected")) {
            incomplete = true;
        }
        // HTTP config writes can continue while an ordinary reverse stop walks through later
        // services. Remove subscribers first so no new runtime side effect is accepted during
        // shutdown, then wait briefly for work already returned by a listener. Persisted config
        // remains valid and is reconciled from disk on the next boot.
        try {
            options.configEvents.clear();
            const result = await options.configEvents.drain({
                timeoutMs: CONFIG_EVENT_DRAIN_TIMEOUT_MS
            });
            if (result.status !== "drained") {
                incomplete = true;
                options.logger.warn(
                    `backend: event drain incomplete; bus=config; ` +
                        `status=${CONFIG_EVENT_DRAIN_STATUS_LOG_LABELS[result.status]}; ` +
                        `pendingCount=${retainedBackendLogCount(result.pending)}; ` +
                        `timeoutMs=${retainedBackendLogTimeoutMs(CONFIG_EVENT_DRAIN_TIMEOUT_MS)}`
                );
            }
        } catch {
            incomplete = true;
        }
        if (incomplete) throw new Error("backend admission quiescence did not complete");
    };

    const daemon = new Daemon({
        services: options.services,
        hostPlatform: options.hostPlatform,
        logger: options.logger,
        // Config listeners control services spread across the startup list (notably the RCS
        // sidecar and helper injector), so quiesce them before ANY dependency starts stopping.
        beforeServicesStop: quiesceConfigEvents
    });
    options.attachHealth(() => daemon.health());

    return {
        daemon,
        start: () => daemon.start(),
        stop: () => {
            // Public shutdown revokes immediately; the daemon-wide quiescence barrier repeats the
            // idempotent revoke before any supervised dependency begins stopping.
            try {
                options.revokeScheduledMessageTick();
            } catch {
                // The daemon-wide barrier retries this revoke and still stops every service.
            }
            return daemon.stop();
        },
        stopStrict: () => {
            try {
                options.revokeScheduledMessageTick();
            } catch {
                // The daemon-wide strict barrier records the repeated failure.
            }
            return daemon.stopStrict();
        }
    };
}

function retainedBackendLogCount(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, BACKEND_RETAINED_LOG_COUNT_MAX);
}

function retainedBackendLogTimeoutMs(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, BACKEND_RETAINED_LOG_TIMEOUT_MS_MAX);
}

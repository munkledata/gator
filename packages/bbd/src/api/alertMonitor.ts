import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { Service } from "../core/lifecycle";
import type { AlertSeverity } from "./operations/alertOperations";

/** Record one dashboard alert and show it on an open dashboard. */
export type RaiseAlert = (type: AlertSeverity, value: string) => void;

export interface AlertText {
    type: AlertSeverity;
    value: string;
}

/**
 * An ongoing problem that raises one alert when it starts and one when it clears, instead of one on
 * every check. It starts cleared, so a condition that is fine from the beginning raises nothing.
 */
export class AlertCondition {
    #active = false;

    constructor(
        private readonly raise: RaiseAlert,
        private readonly started: AlertText,
        private readonly cleared: AlertText
    ) {}

    get active(): boolean {
        return this.#active;
    }

    set(active: boolean): void {
        if (active === this.#active) return;
        this.#active = active;
        const alert = active ? this.started : this.cleared;
        this.raise(alert.type, alert.value);
    }
}

export const HELPER_DISCONNECTED_ALERT_AFTER_MS = 5 * 60 * 1_000;
export const CHAT_DB_QUIET_ALERT_AFTER_MS = 24 * 60 * 60 * 1_000;
export const ALERT_MONITOR_INTERVAL_MS = 60 * 1_000;

export const HELPER_DISCONNECTED_ALERT: AlertText = {
    type: "warn",
    value:
        "The Messages helper has been disconnected for more than 5 minutes, so tapbacks, replies, edits " +
        "and the other restored iMessage features are off. Check that Messages is running on the Mac."
};
export const HELPER_RECONNECTED_ALERT: AlertText = {
    type: "info",
    value: "The Messages helper is connected again."
};
export const CHAT_DB_QUIET_ALERT: AlertText = {
    type: "warn",
    value:
        "No new messages have reached chat.db for 24 hours. If you expected some, check that Messages " +
        "is open and signed in to iMessage on the Mac."
};
export const CHAT_DB_ACTIVE_AGAIN_ALERT: AlertText = {
    type: "info",
    value: "New messages are reaching chat.db again."
};

export interface MessagesHelperStatus {
    /** False when this deployment has no admitted Messages helper; then nothing is watched. */
    artifactAvailable: boolean;
    connected: boolean;
}

export interface AlertMonitorOptions {
    raise: RaiseAlert;
    messagesHelperStatus: () => MessagesHelperStatus;
    logger: Logger;
    now?: () => number;
    intervalMs?: number;
}

export interface AlertMonitorComposition {
    /** A timer only: no health row, no database handle of its own. */
    service: Service;
    /** Call for every new chat.db message the read path sees (incoming or sent). */
    noteChatDbMessage(): void;
}

/**
 * Watch two silent failures a headless Mac can have, once a minute:
 * - the Messages helper has stayed disconnected for 5 minutes (restored features are then off);
 * - chat.db has had no new message, sent or received, for 24 hours while Gator was running (for
 *   example, Messages signed out of iMessage).
 * Each raises one alert when it starts and one when it clears. The quiet clock starts when the
 * monitor starts, so a restart restarts it; the check needs no chat.db query.
 */
export function composeAlertMonitor(options: AlertMonitorOptions): AlertMonitorComposition {
    const now = options.now ?? Date.now;
    const intervalMs = options.intervalMs ?? ALERT_MONITOR_INTERVAL_MS;
    const helper = new AlertCondition(options.raise, HELPER_DISCONNECTED_ALERT, HELPER_RECONNECTED_ALERT);
    const quiet = new AlertCondition(options.raise, CHAT_DB_QUIET_ALERT, CHAT_DB_ACTIVE_AGAIN_ALERT);
    let helperDownSince: number | null = null;
    let lastChatDbMessageAt = now();
    let timer: ReturnType<typeof setInterval> | null = null;

    const checkHelper = (at: number): void => {
        const status = options.messagesHelperStatus();
        if (!status.artifactAvailable || status.connected) {
            helperDownSince = null;
            helper.set(false);
            return;
        }
        helperDownSince ??= at;
        if (at - helperDownSince >= HELPER_DISCONNECTED_ALERT_AFTER_MS) helper.set(true);
    };

    // Each check runs on its own: one that fails skips only itself for that minute, and never stops
    // the timer, the other check or the daemon.
    const guarded = (name: string, run: () => void): void => {
        try {
            run();
        } catch (error) {
            options.logger.warn(`alerts: monitor check failed; check=${name}; ${formatSafeErrorMetadata(error)}`);
        }
    };
    const check = (): void => {
        const at = now();
        guarded("helper", () => checkHelper(at));
        guarded("chat-db", () => {
            if (at - lastChatDbMessageAt >= CHAT_DB_QUIET_ALERT_AFTER_MS) quiet.set(true);
        });
    };

    return {
        service: {
            name: "alert-monitor",
            start: () => {
                if (timer) return;
                lastChatDbMessageAt = now();
                helperDownSince = null;
                check();
                timer = setInterval(check, intervalMs);
                timer.unref?.();
            },
            stop: () => {
                if (timer) clearInterval(timer);
                timer = null;
            }
        },
        noteChatDbMessage: () => {
            lastChatDbMessageAt = now();
            quiet.set(false);
        }
    };
}

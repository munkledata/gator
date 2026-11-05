import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
    ADMIN_ALERT_FIXTURE,
    AdminAlertSchema,
    AdminDashboardOperations,
    CLEAR_ALERTS_SUCCESS_FIXTURE,
    LIST_ALERTS_SUCCESS_FIXTURE,
    MARK_ALERTS_READ_SUCCESS_FIXTURE,
    type AdminAlert,
    type MarkAlertsReadInput
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";

const EmptyInputSchema = z.object({}).strict();

/** Small state boundary shared by the first-class routes and temporary compatibility channels. */
export interface AlertStore {
    list(): AdminAlert[];
    clear(): number;
    markRead(ids: readonly string[]): number;
}

/** An alert's `type` is its severity; the dashboard shows these three with their own icon. */
export type AlertSeverity = "error" | "warn" | "info";

/** The store keeps only the newest alerts; the dashboard shows the newest 25 of them. */
export const ALERT_HISTORY_MAX = 200;
/** The same alert (same type and text) raised again within this window is skipped. */
export const ALERT_REPEAT_WINDOW_MS = 60 * 60 * 1_000;

export interface InMemoryAlertStoreOptions {
    now?: () => number;
    newId?: () => string;
}

/**
 * Alerts are process-local: they live in memory, so a restart empties the list. The server's own
 * monitors add them (see composeAlerts and alertMonitor); the dashboard lists, marks and clears them.
 */
export class InMemoryAlertStore implements AlertStore {
    private readonly alerts: AdminAlert[];
    private readonly now: () => number;
    private readonly newId: () => string;

    constructor(initial: readonly AdminAlert[] = [], options: InMemoryAlertStoreOptions = {}) {
        this.alerts = initial.map(alert => AdminAlertSchema.parse(alert));
        this.now = options.now ?? Date.now;
        this.newId = options.newId ?? randomUUID;
    }

    list(): AdminAlert[] {
        return this.alerts.map(alert => ({ ...alert }));
    }

    /**
     * Record a new unread alert and return a copy of it, or null when the same type and text was
     * already recorded within the last hour (a flapping condition then adds one alert, not dozens).
     * Only the newest ALERT_HISTORY_MAX alerts are kept.
     */
    add(type: AlertSeverity, value: string): AdminAlert | null {
        const created = this.now();
        const repeat = this.alerts.some(
            alert => alert.type === type && alert.value === value && created - alert.created < ALERT_REPEAT_WINDOW_MS
        );
        if (repeat) return null;
        const alert = AdminAlertSchema.parse({ id: this.newId(), type, value, created, isRead: false });
        this.alerts.push(alert);
        if (this.alerts.length > ALERT_HISTORY_MAX) this.alerts.splice(0, this.alerts.length - ALERT_HISTORY_MAX);
        return { ...alert };
    }

    clear(): number {
        const removed = this.alerts.length;
        this.alerts.length = 0;
        return removed;
    }

    markRead(ids: readonly string[]): number {
        if (ids.length === 0) return 0;
        const requested = new Set(ids);
        let updated = 0;
        for (const alert of this.alerts) {
            if (alert.isRead || !requested.has(alert.id)) continue;
            alert.isRead = true;
            updated += 1;
        }
        return updated;
    }
}

export interface AlertOperationDeps {
    store: AlertStore;
}

/** Password-authenticated alert history controls used by the dashboard. */
export function buildAlertOperations(deps: AlertOperationDeps): Operation[] {
    const listContract = AdminDashboardOperations.listAlerts;
    const clearContract = AdminDashboardOperations.clearAlerts;
    const markReadContract = AdminDashboardOperations.markAlertsAsRead;

    return [
        defineContractOperation({
            name: listContract.name,
            method: listContract.method,
            path: listContract.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: listContract.outputSchema,
            summary: "Process-local dashboard alerts",
            examples: [{ name: "one-alert", input: {}, output: LIST_ALERTS_SUCCESS_FIXTURE }],
            handler: () => ({ alerts: deps.store.list() })
        }),
        defineContractOperation({
            name: clearContract.name,
            method: clearContract.method,
            path: clearContract.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: clearContract.outputSchema,
            summary: "Clear process-local dashboard alerts",
            examples: [{ name: "one-removed", input: {}, output: CLEAR_ALERTS_SUCCESS_FIXTURE }],
            handler: () => ({ removed: deps.store.clear() })
        }),
        defineContractOperation({
            name: markReadContract.name,
            method: markReadContract.method,
            path: markReadContract.path,
            auth: true,
            input: markReadContract.inputSchema,
            outputSchema: markReadContract.outputSchema,
            summary: "Mark selected dashboard alerts as read",
            examples: [
                {
                    name: "one-marked-read",
                    input: { ids: [ADMIN_ALERT_FIXTURE.id] },
                    output: MARK_ALERTS_READ_SUCCESS_FIXTURE
                }
            ],
            handler: (_ctx, input: MarkAlertsReadInput) => {
                if (input.ids.length === 0) return { updated: 0 };
                return { updated: deps.store.markRead(input.ids) };
            }
        })
    ];
}

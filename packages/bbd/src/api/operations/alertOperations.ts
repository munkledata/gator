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

/**
 * Alerts were historically process-local. This store preserves that behavior while making its
 * ownership explicit; no producer is invented here, so production starts with an empty list.
 */
export class InMemoryAlertStore implements AlertStore {
    private readonly alerts: AdminAlert[];

    constructor(initial: readonly AdminAlert[] = []) {
        this.alerts = initial.map(alert => AdminAlertSchema.parse(alert));
    }

    list(): AdminAlert[] {
        return this.alerts.map(alert => ({ ...alert }));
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

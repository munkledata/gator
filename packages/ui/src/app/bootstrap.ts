import {
    createSelector,
    createSlice,
    type Dispatch,
    type PayloadAction,
    type ThunkAction,
    type UnknownAction
} from '@reduxjs/toolkit';
import type { AdminAlert, ConfigAuthority, ConfigSnapshotResult } from '@bluebubbles/admin-contract';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { adminContractClient } from 'lib/adminContractClient';

import { checkPermissions, getAlerts, getDevices, getPrivateApiRequirements } from './utils/IpcUtils';
import type { ConfigState } from './configContract';
import {
    applyConfigSnapshot,
    configRereadFailed,
    configWriteSettlementChanged,
    nextConfigReadSeq,
    rereadConfig
} from './configPersistence';
import { configSnapshotApplied } from './slices/ConfigSlice';
import type { ConfigMutationState } from './slices/ConfigMutationSlice';
import { replaceAll as replaceAllDevices } from './slices/DevicesSlice';
import { replacePermissions, replacePrivateApiRequirements } from './slices/RuntimeStatusSlice';
import { replaceAll as replaceAllWebhooks } from './slices/WebhooksSlice';
import { listWebhooks } from './utils/WebhooksApi';
import {
    add as addAlert,
    addAll as addAllAlerts,
    clear as clearAlerts,
    type NotificationItem
} from './slices/NotificationsSlice';

export const BOOTSTRAP_RESOURCES = [
    'config',
    'devices',
    'alerts',
    'webhooks',
    'privateApiRequirements',
    'permissions'
] as const;

export const BOOTSTRAP_RESOURCE_TIMEOUT_MS = 15_000;

export type BootstrapResource = (typeof BOOTSTRAP_RESOURCES)[number];
export type BootstrapResourceStatus = 'idle' | 'loading' | 'ready' | 'degraded' | 'retryable-error';
export type BootstrapPhase = 'idle' | 'loading' | 'ready' | 'degraded' | 'error';

export interface BootstrapResourceState {
    status: BootstrapResourceStatus;
    retrying: boolean;
    error: string | null;
    diagnostics: string[];
}

interface LiveAlertMarker {
    id: string | number;
    revision?: number;
    timestamp: number;
}

export interface BootstrapState {
    /** The boot and revision of the config snapshot shown, once one has been accepted. */
    configAuthority?: ConfigAuthority;
    /** The number of the newest config read whose snapshot was applied (nextConfigReadSeq). */
    configAppliedRead?: number;
    /** The settings in that snapshot, as the server sent them (pending choices are not in here). */
    configServerValues?: ConfigState;
    /** That snapshot's own diagnostics (unknown fields it carried). */
    configSnapshotDiagnostics?: string[];
    /** Shows the "Waiting for a settings change" box. */
    configWriteAwaitingSettlement?: boolean;
    alertsRevision?: number;
    alertsRefreshRequestRevision?: number;
    liveAlertRevision?: number;
    liveAlertTracking?: boolean;
    liveAlertMarkers?: LiveAlertMarker[];
    resources: Record<BootstrapResource, BootstrapResourceState>;
}

// Mirrors the notification slice's visible-list capacity so marker pruning follows the same order.
const MAX_TRACKED_LIVE_ALERTS = 25;

const resourceState = (): BootstrapResourceState => ({
    status: 'idle',
    retrying: false,
    error: null,
    diagnostics: []
});

export const initialBootstrapState: BootstrapState = {
    configAppliedRead: 0,
    configWriteAwaitingSettlement: false,
    alertsRevision: 0,
    alertsRefreshRequestRevision: 0,
    liveAlertRevision: 0,
    liveAlertTracking: false,
    liveAlertMarkers: [],
    resources: {
        config: resourceState(),
        devices: resourceState(),
        alerts: resourceState(),
        webhooks: resourceState(),
        privateApiRequirements: resourceState(),
        permissions: resourceState()
    }
};

export const RESOURCE_ERRORS: Record<BootstrapResource, string> = {
    config: 'Could not load the saved configuration. Check that the local server is running, then retry.',
    devices: 'Could not load registered devices.',
    alerts: 'Could not load server alerts.',
    webhooks: 'Could not load registered webhooks.',
    privateApiRequirements: 'Could not check legacy Private API requirements.',
    permissions: 'Could not check macOS permissions.'
};

export const RESOURCE_LABELS: Record<BootstrapResource, string> = {
    config: 'Configuration',
    devices: 'Devices',
    alerts: 'Alerts',
    webhooks: 'Webhooks',
    privateApiRequirements: 'Legacy Private API requirements',
    permissions: 'macOS permissions'
};

const BootstrapSlice = createSlice({
    name: 'bootstrap',
    initialState: initialBootstrapState,
    reducers: {
        alertsRevisionAdvanced: state => {
            state.alertsRevision = (state.alertsRevision ?? 0) + 1;
        },
        alertsRefreshTrackingStarted: (state, action: PayloadAction<Array<Omit<LiveAlertMarker, 'revision'>>>) => {
            state.alertsRefreshRequestRevision = (state.alertsRefreshRequestRevision ?? 0) + 1;
            state.liveAlertTracking = true;
            state.liveAlertMarkers = action.payload.slice(0, MAX_TRACKED_LIVE_ALERTS);
        },
        alertsRefreshTrackingStopped: state => {
            state.liveAlertTracking = false;
            state.liveAlertMarkers = [];
        },
        resourcesStarted: (state, action: PayloadAction<BootstrapResource[]>) => {
            for (const resource of action.payload) {
                const current = state.resources[resource];
                if (current.status === 'retryable-error' || current.status === 'degraded') {
                    current.retrying = true;
                } else {
                    current.status = 'loading';
                    current.error = null;
                    current.diagnostics = [];
                }
            }
        },
        resourceSucceeded: (state, action: PayloadAction<{ resource: BootstrapResource; diagnostics?: string[] }>) => {
            const diagnostics = action.payload.diagnostics ?? [];
            state.resources[action.payload.resource] = {
                status: diagnostics.length > 0 ? 'degraded' : 'ready',
                retrying: false,
                error: null,
                diagnostics
            };
        },
        resourceFailed: (
            state,
            action: PayloadAction<{
                resource: BootstrapResource;
                error: string;
                diagnostic?: string;
            }>
        ) => {
            const previous = state.resources[action.payload.resource];
            const retainedUsableConfig =
                action.payload.resource === 'config' && previous.status === 'degraded' && previous.retrying;
            state.resources[action.payload.resource] = {
                // A failed first config load is blocking. A failed retry after a validated config
                // snapshot must not throw an established user out of the usable dashboard.
                status: retainedUsableConfig ? 'degraded' : 'retryable-error',
                retrying: false,
                error: action.payload.error,
                diagnostics: [
                    ...previous.diagnostics,
                    action.payload.diagnostic ?? `startup.${action.payload.resource}.load_failed`
                ].filter((value, index, all) => all.indexOf(value) === index)
            };
        },
        resourceDiagnosticReported: (
            state,
            action: PayloadAction<{ resource: BootstrapResource; diagnostic: string }>
        ) => {
            const current = state.resources[action.payload.resource];
            if (!current.diagnostics.includes(action.payload.diagnostic)) {
                current.diagnostics.push(action.payload.diagnostic);
            }
            if (current.status === 'ready') current.status = 'degraded';
        }
    },
    extraReducers: builder => {
        builder
            .addCase(configSnapshotApplied, (state, action) => {
                const { authority, readSeq, values, diagnostics } = action.payload;
                state.configAuthority = { generation: authority.generation, revision: authority.revision };
                if (readSeq !== null) state.configAppliedRead = Math.max(state.configAppliedRead ?? 0, readSeq);
                state.configServerValues = values;
                state.configSnapshotDiagnostics = diagnostics;
                state.resources.config = {
                    status: diagnostics.length > 0 ? 'degraded' : 'ready',
                    retrying: false,
                    error: null,
                    diagnostics
                };
            })
            .addCase(configWriteSettlementChanged, (state, action) => {
                state.configWriteAwaitingSettlement = action.payload;
            })
            .addCase(configRereadFailed, (state, action) => {
                const current = state.resources.config;
                if (!current.diagnostics.includes(action.payload)) current.diagnostics.push(action.payload);
                current.retrying = false;
                if (current.status === 'ready' || current.status === 'loading') current.status = 'degraded';
            })
            .addCase(addAlert, (state, action) => {
                if (!state.liveAlertTracking) return;
                const { id, timestamp } = action.payload;
                if ((typeof id !== 'string' && typeof id !== 'number') || !(timestamp instanceof Date)) return;

                const markers = state.liveAlertMarkers ?? [];
                const existing = markers.find(marker => marker.id === id);
                // NotificationsSlice ignores a duplicate ID, so the shadow list must too.
                if (existing) return;

                const revision = (state.liveAlertRevision ?? 0) + 1;
                state.liveAlertRevision = revision;
                markers.push({ id, revision, timestamp: timestamp.getTime() });
                markers.sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
                state.liveAlertMarkers = markers.slice(0, MAX_TRACKED_LIVE_ALERTS);
            })
            .addCase(addAllAlerts, (state, action) => {
                if (!state.liveAlertTracking) return;
                const markers = state.liveAlertMarkers ?? [];
                let added = 0;
                for (const { id, timestamp } of action.payload) {
                    if (
                        (typeof id !== 'string' && typeof id !== 'number') ||
                        !(timestamp instanceof Date) ||
                        markers.some(marker => marker.id === id)
                    )
                        continue;
                    // Full-list/startup additions affect visibility but are not live arrivals.
                    markers.push({ id, timestamp: timestamp.getTime() });
                    added += 1;
                }
                if (added > 0) {
                    markers.sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
                    state.liveAlertMarkers = markers.slice(0, MAX_TRACKED_LIVE_ALERTS);
                }
            })
            .addCase(clearAlerts, state => {
                if (state.liveAlertTracking) state.liveAlertMarkers = [];
            });
    }
});

const {
    alertsRefreshTrackingStarted,
    alertsRefreshTrackingStopped,
    alertsRevisionAdvanced
} = BootstrapSlice.actions;
export const { resourcesStarted, resourceSucceeded, resourceFailed, resourceDiagnosticReported } =
    BootstrapSlice.actions;

interface BootstrapRootState {
    bootstrap: BootstrapState;
    config: ConfigState;
    configMutations: ConfigMutationState;
    notificationStore?: {
        notifications: NotificationItem[];
    };
}

/**
 * Show one config-snapshot event. Revisions restart with every daemon boot, so an event from another
 * boot is not compared with the one shown: it only starts a fresh read.
 */
export const acceptLiveVersionedConfigSnapshot =
    (snapshot: ConfigSnapshotResult): ThunkAction<void, BootstrapRootState, unknown, UnknownAction> =>
    (dispatch, getState) => {
        const current = getState().bootstrap.configAuthority;
        if (current && current.generation !== snapshot.authority.generation) {
            void rereadConfig(dispatch, getState);
            return;
        }
        try {
            applyConfigSnapshot(dispatch, getState, snapshot, null);
        } catch {
            dispatch(
                resourceDiagnosticReported({
                    resource: 'config',
                    diagnostic: 'startup.config.invalid_versioned_update_ignored'
                })
            );
        }
    };

export const selectBootstrapPhase = (state: BootstrapRootState): BootstrapPhase => {
    const resources = state.bootstrap.resources;
    const statuses = BOOTSTRAP_RESOURCES.map(resource => resources[resource].status);
    if (statuses.every(status => status === 'idle')) return 'idle';
    if (resources.config.status === 'retryable-error') return 'error';
    if (resources.config.status !== 'ready' && resources.config.status !== 'degraded') return 'loading';
    if (statuses.some(status => status === 'idle' || status === 'loading')) return 'loading';
    if (statuses.some(status => status === 'retryable-error' || status === 'degraded')) return 'degraded';
    return 'ready';
};

export const selectFailedBootstrapResources = createSelector(
    [(state: BootstrapRootState) => state.bootstrap.resources],
    resources => BOOTSTRAP_RESOURCES.filter(resource => resources[resource].status === 'retryable-error')
);

export const selectProblemBootstrapResources = createSelector(
    [(state: BootstrapRootState) => state.bootstrap.resources],
    resources =>
        BOOTSTRAP_RESOURCES.filter(
            resource => resources[resource].status === 'retryable-error' || resources[resource].status === 'degraded'
        )
);

const projectAlerts = (alerts: readonly AdminAlert[]): NotificationItem[] =>
    alerts.map(alert => ({
        id: alert.id,
        message: alert.value,
        type: alert.type,
        timestamp: new Date(alert.created),
        read: alert.isRead
    }));

class BootstrapResourceCancelledError extends Error {}
class BootstrapResourceTimeoutError extends Error {}
class BootstrapResourceSupersededError extends Error {}

const throwIfCancelled = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw new BootstrapResourceCancelledError();
};

const throwIfSuperseded = (isCurrent?: () => boolean): void => {
    if (isCurrent && !isCurrent()) throw new BootstrapResourceSupersededError();
};

const readAlerts = async (signal?: AbortSignal, isCurrent?: () => boolean): Promise<NotificationItem[]> => {
    const alerts = await getAlerts();
    throwIfCancelled(signal);
    throwIfSuperseded(isCurrent);
    const items = projectAlerts(alerts);
    throwIfSuperseded(isCurrent);
    return items;
};

const applyAlerts = (
    dispatch: Dispatch<UnknownAction>,
    items: NotificationItem[],
    replace: boolean,
    preservedItems: NotificationItem[] = []
): void => {
    if (replace) dispatch(clearAlerts());
    dispatch(addAllAlerts([...items, ...preservedItems]));
};

/**
 * Re-read the alert list without letting an older startup read later replace its data or status;
 * authority advances only after the GET validates. `refreshAfterReconnect` calls it.
 */
export const refreshAlertsFromEvent =
    (): ThunkAction<Promise<void>, BootstrapRootState, unknown, UnknownAction> => async (dispatch, getState) => {
        dispatch(
            alertsRefreshTrackingStarted(
                (getState().notificationStore?.notifications ?? []).map(({ id, timestamp }) => ({
                    id,
                    timestamp: timestamp.getTime()
                }))
            )
        );
        const requestRevision = getState().bootstrap.alertsRefreshRequestRevision ?? 0;
        const startingLiveAlertRevision = getState().bootstrap.liveAlertRevision ?? 0;
        const isCurrentRequest = (): boolean =>
            (getState().bootstrap.alertsRefreshRequestRevision ?? 0) === requestRevision;

        try {
            const items = await readAlerts();
            if (!isCurrentRequest()) return;
            const liveAlertIds = new Set(
                (getState().bootstrap.liveAlertMarkers ?? [])
                    .filter(marker => (marker.revision ?? 0) > startingLiveAlertRevision)
                    .map(marker => marker.id)
            );
            const preservedItems = (getState().notificationStore?.notifications ?? []).filter(item =>
                liveAlertIds.has(item.id)
            );
            dispatch(alertsRevisionAdvanced());
            dispatch(alertsRefreshTrackingStopped());
            applyAlerts(dispatch, items, true, preservedItems);
            dispatch(resourceSucceeded({ resource: 'alerts' }));
        } catch {
            if (!isCurrentRequest()) return;
            dispatch(alertsRefreshTrackingStopped());
            dispatch(resourceFailed({ resource: 'alerts', error: RESOURCE_ERRORS.alerts }));
        }
    };

/**
 * After the dashboard's socket reconnects, the daemon may have restarted: read the config snapshot
 * and the alerts again. A restarted daemon need not send a config event, and it keeps its alerts in
 * memory only, so its list starts empty. (The status panels read again on their own: UseStatusRead.ts
 * and UseBoundedRead.ts.)
 */
export const refreshAfterReconnect =
    (): ThunkAction<Promise<void>, BootstrapRootState, unknown, UnknownAction> => async (dispatch, getState) => {
        await Promise.all([rereadConfig(dispatch, getState), dispatch(refreshAlertsFromEvent())]);
    };

type BootstrapLoader = (
    dispatch: Dispatch<UnknownAction>,
    signal: AbortSignal,
    isCurrent: (() => boolean) | undefined,
    getState: () => BootstrapRootState
) => Promise<string[]>;

const LOADERS: Record<BootstrapResource, BootstrapLoader> = {
    config: async (dispatch, signal, _isCurrent, getState) => {
        // A shipped build serves the dashboard from its own daemon, which always has this route.
        // Any failure here, including a 404, is a startup failure with the usual retry.
        const readSeq = nextConfigReadSeq();
        const snapshot = await adminContractClient.getConfigSnapshot();
        throwIfCancelled(signal);
        // A snapshot no newer than the one shown (a live event got there first) is still a good
        // read: it confirms the shown snapshot, so that snapshot's diagnostics stay.
        return (
            applyConfigSnapshot(dispatch, getState, snapshot, readSeq) ??
            getState().bootstrap.configSnapshotDiagnostics ??
            []
        );
    },
    devices: async (dispatch, signal) => {
        const devices = await getDevices();
        throwIfCancelled(signal);
        dispatch(replaceAllDevices(devices));
        return [];
    },
    alerts: async (dispatch, signal, isCurrent) => {
        const items = await readAlerts(signal, isCurrent);
        throwIfSuperseded(isCurrent);
        applyAlerts(dispatch, items, false);
        return [];
    },
    webhooks: async (dispatch, signal) => {
        // Webhook administration is intentionally desktop-only. A remote browser has no preload
        // bridge, so treat this resource as inapplicable instead of showing a false startup failure.
        if (!isAdminRouteBridgeAvailable()) return [];
        const webhooks = await listWebhooks();
        throwIfCancelled(signal);
        dispatch(replaceAllWebhooks(webhooks));
        return [];
    },
    privateApiRequirements: async (dispatch, signal) => {
        const requirements = await getPrivateApiRequirements();
        throwIfCancelled(signal);
        dispatch(replacePrivateApiRequirements(requirements));
        return [];
    },
    permissions: async (dispatch, signal) => {
        const permissions = await checkPermissions();
        throwIfCancelled(signal);
        dispatch(replacePermissions(permissions));
        return [];
    }
};

const loadWithDeadline = async (
    resource: BootstrapResource,
    dispatch: Dispatch<UnknownAction>,
    timeoutMs: number,
    getState: () => BootstrapRootState,
    isCurrent?: () => boolean
): Promise<string[]> => {
    // The current bridge methods do not accept AbortSignal. Aborting still prevents their late
    // results from reaching Redux because every loader checks this signal immediately after I/O.
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
            controller.abort();
            reject(new BootstrapResourceTimeoutError());
        }, timeoutMs);
    });

    try {
        return await Promise.race([LOADERS[resource](dispatch, controller.signal, isCurrent, getState), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

/**
 * Load the startup resources concurrently while retaining an independent retry state for each one.
 * Calling the default bootstrap twice is a no-op after the first synchronous `resourcesStarted`
 * action, which makes React Strict Mode safe without a module-global promise.
 */
export const bootstrapApplication =
    (
        requestedResources?: readonly BootstrapResource[],
        timeoutMs = BOOTSTRAP_RESOURCE_TIMEOUT_MS
    ): ThunkAction<Promise<void>, BootstrapRootState, unknown, UnknownAction> =>
    async (dispatch, getState) => {
        // An event can fail one resource before React mounts. In that case the aggregate phase is no
        // longer `idle`, but the untouched resources still need their first load. Checking the
        // individual states also keeps Strict Mode safe: the first dispatch marks every idle resource
        // synchronously, so the replay has nothing left to start.
        if (
            !requestedResources &&
            !BOOTSTRAP_RESOURCES.some(resource => getState().bootstrap.resources[resource].status === 'idle')
        )
            return;

        const requested = [
            ...new Set(
                requestedResources ??
                    BOOTSTRAP_RESOURCES.filter(resource => {
                        const status = getState().bootstrap.resources[resource].status;
                        return status === 'idle' || status === 'retryable-error';
                    })
            )
        ];
        const eligible = requested.filter(resource => {
            const current = getState().bootstrap.resources[resource];
            return current.status !== 'loading' && !current.retrying;
        });
        if (eligible.length === 0) return;

        const startingAlertsRevision = eligible.includes('alerts')
            ? (getState().bootstrap.alertsRevision ?? 0)
            : undefined;
        const configShownAtStart = getState().bootstrap.configAuthority;
        dispatch(resourcesStarted(eligible));
        await Promise.all(
            eligible.map(async resource => {
                // A newer live alert refresh fences an older startup read of the alerts. Config needs
                // no fence: its snapshots carry their own boot and revision (applyConfigSnapshot).
                const isCurrent =
                    resource !== 'alerts'
                        ? undefined
                        : () => (getState().bootstrap.alertsRevision ?? 0) === startingAlertsRevision;

                try {
                    const diagnostics = await loadWithDeadline(resource, dispatch, timeoutMs, getState, isCurrent);
                    if (isCurrent && !isCurrent()) return;
                    dispatch(resourceSucceeded({ resource, diagnostics }));
                } catch (error) {
                    if (error instanceof BootstrapResourceSupersededError || (isCurrent && !isCurrent())) return;
                    // A config snapshot shown while this read was out (a live event) makes its failure moot.
                    if (resource === 'config' && getState().bootstrap.configAuthority !== configShownAtStart) return;
                    dispatch(
                        resourceFailed({
                            resource,
                            error: RESOURCE_ERRORS[resource],
                            diagnostic:
                                error instanceof BootstrapResourceTimeoutError
                                    ? `startup.${resource}.timed_out`
                                    : undefined
                        })
                    );
                }
            })
        );
    };

export default BootstrapSlice.reducer;

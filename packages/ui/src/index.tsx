import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import {
    AdminDashboardEvents,
    parseConfigSnapshot,
    type RendererLogEntry
} from '@bluebubbles/admin-contract';
import { onEvent } from 'lib/apiClient';
import { onDaemonReconnect } from 'lib/daemonConnection';
import React from 'react';
import { createRoot } from 'react-dom/client';

import { Provider } from 'react-redux';
import App from './app/App';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { gatorCssVariablesResolver, theme } from './theme';
import { store } from './app/store';
import { add as addLog } from './app/slices/LogsSlice';
import { add as addAlert } from './app/slices/NotificationsSlice';
import { getRandomInt } from './app/utils/GenericUtils';
import {
    acceptLiveVersionedConfigSnapshot,
    refreshAfterReconnect,
    resourceDiagnosticReported
} from './app/bootstrap';

// Initial configuration, devices, alerts, requirements, and permissions are loaded together by
// App's typed bootstrap coordinator. Keeping event subscriptions here lets updates arrive normally
// after that first authoritative snapshot.

const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Live log lines come over Electron IPC, not the socket. Electron main and then the preload each
// check the entry (packages/server/src/rendererLogPolicy.ts) and hand over a fresh { message, type }.
onEvent(AdminDashboardEvents.newLog.name, (data: unknown) => {
    const event = data as RendererLogEntry;
    store.dispatch(addLog({
        id: String(getRandomInt(999999999)),
        message: event.message,
        type: event.type,
        timestamp: new Date()
    }));
});

// Config changes arrive as versioned snapshots.
onEvent(AdminDashboardEvents.configSnapshot.name, (data: unknown) => {
    const snapshot = parseConfigSnapshot(data);
    if (snapshot === null) {
        store.dispatch(resourceDiagnosticReported({
            resource: 'config',
            diagnostic: 'startup.config.invalid_versioned_update_ignored'
        }));
        return;
    }
    store.dispatch(acceptLiveVersionedConfigSnapshot(snapshot));
});

onEvent(AdminDashboardEvents.newAlert.name, (alert: unknown) => {
    if (!isRecord(alert) || typeof alert.value !== 'string' || typeof alert.type !== 'string') {
        store.dispatch(resourceDiagnosticReported({
            resource: 'alerts',
            diagnostic: 'startup.alerts.invalid_event_ignored'
        }));
        return;
    }

    store.dispatch(addAlert({
        id: typeof alert.id === 'string' || typeof alert.id === 'number'
            ? alert.id
            : String(getRandomInt(999999999)),
        message: alert.value,
        type: alert.type,
        timestamp: typeof alert.created === 'number' ? new Date(alert.created) : new Date(),
        read: alert.isRead === true
    }));
});

// The daemon may have restarted while the socket was away: read the settings and alerts again.
onDaemonReconnect(() => {
    void store.dispatch(refreshAfterReconnect());
});

const domNode = document.getElementById('root')!;
const root = createRoot(domNode);

root.render(
    <React.StrictMode>
        <Provider store={store}>
            <MantineProvider
                theme={theme}
                forceColorScheme="dark"
                cssVariablesResolver={gatorCssVariablesResolver}
            >
                <Notifications position="top-right" />
                <App />
            </MantineProvider>
        </Provider>
    </React.StrictMode>
);

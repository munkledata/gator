/**
 * Whether the dashboard's live (Socket.IO) connection to the daemon is up. apiClient.ts reports the
 * socket's connects and disconnects here, and the badge beside "Gator" shows the state.
 *
 * Socket.IO tries again by itself after a lost connection, for example while the daemon restarts.
 * A connect after a disconnect is a reconnect: the daemon may have restarted, and what the
 * dashboard shows may be from before. `onDaemonReconnect` listeners then read it again.
 */
export type DaemonConnectionState = 'connecting' | 'connected' | 'reconnecting';

let state: DaemonConnectionState = 'connecting';
let connectedBefore = false;
const stateListeners = new Set<() => void>();
const reconnectListeners = new Set<() => void>();

const subscribe = (listeners: Set<() => void>, listener: () => void): (() => void) => {
    // Its own entry, so that subscribing the same function twice also needs two unsubscribes.
    const entry = (): void => listener();
    listeners.add(entry);
    return () => {
        listeners.delete(entry);
    };
};

const notify = (listeners: Set<() => void>): void => {
    for (const listener of [...listeners]) listener();
};

export const getDaemonConnectionState = (): DaemonConnectionState => state;

/** For useSyncExternalStore: calls `listener` after every change of the state. */
export const subscribeDaemonConnection = (listener: () => void): (() => void) =>
    subscribe(stateListeners, listener);

/** Calls `listener` after every reconnect (a connect after a disconnect), until unsubscribed. */
export const onDaemonReconnect = (listener: () => void): (() => void) => subscribe(reconnectListeners, listener);

/** The socket connected (apiClient.ts). */
export const daemonConnected = (): void => {
    if (state === 'connected') return;
    const reconnected = connectedBefore;
    state = 'connected';
    connectedBefore = true;
    notify(stateListeners);
    if (reconnected) notify(reconnectListeners);
};

/** The socket lost its connection (apiClient.ts); Socket.IO keeps trying. */
export const daemonDisconnected = (): void => {
    if (state !== 'connected') return;
    state = 'reconnecting';
    notify(stateListeners);
};

import React from 'react';
import type {
    AdminCapabilityEntry,
    AdminCapabilityId,
    AdminCapabilityMatrixResult
} from '@bluebubbles/admin-contract/capabilities';
import { adminContractClient } from 'lib/adminContractClient';
import { AdminDashboardEvents } from '@bluebubbles/admin-contract';
import { offEvent, onEvent } from 'lib/apiClient';
import { onDaemonReconnect } from 'lib/daemonConnection';

type CapabilityMatrixLoadStatus = 'loading' | 'ready' | 'error';

interface CapabilityMatrixContextValue {
    status: CapabilityMatrixLoadStatus;
    matrix: AdminCapabilityMatrixResult | null;
    loadedAt: number | null;
    retry(): void;
}

const CapabilityMatrixContext = React.createContext<CapabilityMatrixContextValue>({
    status: 'loading',
    matrix: null,
    loadedAt: null,
    retry: () => undefined
});

export const CapabilityMatrixProvider = ({ children }: React.PropsWithChildren): React.JSX.Element => {
    const [status, setStatus] = React.useState<CapabilityMatrixLoadStatus>('loading');
    const [matrix, setMatrix] = React.useState<AdminCapabilityMatrixResult | null>(null);
    const [loadedAt, setLoadedAt] = React.useState<number | null>(null);
    const mountedRef = React.useRef(false);
    const generationRef = React.useRef(0);

    const load = React.useCallback((): void => {
        const generation = ++generationRef.current;
        setStatus('loading');
        void adminContractClient.getCapabilityMatrix()
            .then(result => {
                if (!mountedRef.current || generation !== generationRef.current) return;
                setMatrix(result);
                setLoadedAt(Date.now());
                setStatus('ready');
            })
            .catch(() => {
                if (!mountedRef.current || generation !== generationRef.current) return;
                setMatrix(null);
                setLoadedAt(null);
                setStatus('error');
            });
    }, []);

    React.useEffect(() => {
        mountedRef.current = true;
        load();
        const refreshAfterConfigChange = (): void => load();
        onEvent(AdminDashboardEvents.configSnapshot.name, refreshAfterConfigChange);
        // After a reconnect the daemon may have restarted, and it need not send a config event.
        const stopReconnectRefresh = onDaemonReconnect(load);
        return () => {
            stopReconnectRefresh();
            offEvent(AdminDashboardEvents.configSnapshot.name, refreshAfterConfigChange);
            mountedRef.current = false;
            generationRef.current += 1;
        };
    }, [load]);

    const value = React.useMemo<CapabilityMatrixContextValue>(
        () => ({ status, matrix, loadedAt, retry: load }),
        [load, loadedAt, matrix, status]
    );
    return (
        <CapabilityMatrixContext.Provider value={value}>
            {children}
        </CapabilityMatrixContext.Provider>
    );
};

export const useCapabilityMatrix = (): CapabilityMatrixContextValue =>
    React.useContext(CapabilityMatrixContext);

export const useCapability = (
    id: AdminCapabilityId
): {
    status: CapabilityMatrixLoadStatus;
    capability: AdminCapabilityEntry | null;
    available: boolean;
} => {
    const { status, matrix } = useCapabilityMatrix();
    const capability = matrix?.capabilities.find(entry => entry.id === id) ?? null;
    return {
        status,
        capability,
        available: status === 'ready' && capability?.availability === 'available'
    };
};

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    ActionIcon,
    Text,
    List,
    Tooltip
} from '@mantine/core';
import { useDisclosure, useReducedMotion } from '@mantine/hooks';
import { BiRefresh } from 'app/components/UiIcon';
import { getPrivateApiStatus } from '../utils/IpcUtils';
import { CardValue, RuntimeCardFrame } from './RequirementsCard';
import './PrivateApiStatus.css';

const STATUS_REQUEST_TIMEOUT_MS = 4000;
const STATUS_REFRESH_ERROR = 'Unable to refresh Private API status. Try again.';

type PrivateApiStatusResult = Awaited<ReturnType<typeof getPrivateApiStatus>>;

export type PrivateApiStatusSnapshot = Pick<
    PrivateApiStatusResult,
    'available' | 'connected' | 'enabled' | 'ft_available' | 'ft_connected' | 'ft_enabled'
>;

interface PrivateApiStatusProps {
    onConfirmedStatus?: (status: PrivateApiStatusSnapshot) => void;
}

const confirmedStatusSnapshot = (value: PrivateApiStatusResult): PrivateApiStatusSnapshot => ({
    available: value.available,
    connected: value.connected,
    enabled: value.enabled,
    ft_available: value.ft_available,
    ft_connected: value.ft_connected,
    ft_enabled: value.ft_enabled
});

const getStatusWithTimeout = async (): Promise<PrivateApiStatusResult> => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            getPrivateApiStatus(),
            new Promise<never>((_resolve, reject) => {
                timeoutId = setTimeout(() => reject(), STATUS_REQUEST_TIMEOUT_MS);
            })
        ]);
    } finally {
        if (timeoutId !== null) clearTimeout(timeoutId);
    }
};

export const PrivateApiStatus = ({ onConfirmedStatus }: PrivateApiStatusProps): React.JSX.Element => {
    const [showProgress, { open: openProgress, close: closeProgress }] = useDisclosure();
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [refreshError, setRefreshError] = useState('');
    const [status, setStatus] = useState<PrivateApiStatusSnapshot | null>(null);
    const confirmedStatusCallback = useRef(onConfirmedStatus);
    const cardRef = useRef<HTMLDivElement>(null);
    const activeRequest = useRef<{ generation: number } | null>(null);
    const requestGeneration = useRef(0);
    const spinnerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const reducedMotion = useReducedMotion();

    useEffect(() => {
        confirmedStatusCallback.current = onConfirmedStatus;
    }, [onConfirmedStatus]);

    // The retired capability cannot become available in the background. Load once and let an
    // explicit refresh retry server reachability or pick up an older saved-toggle change.
    const refreshStatus = useCallback(async (focusCard = false): Promise<void> => {
        if (activeRequest.current) return;
        if (focusCard) cardRef.current?.focus();
        const generation = ++requestGeneration.current;
        activeRequest.current = { generation };
        setIsRefreshing(true);
        setRefreshError('');
        if (spinnerTimer.current) clearTimeout(spinnerTimer.current);
        openProgress();

        try {
            const nextStatus = confirmedStatusSnapshot(await getStatusWithTimeout());
            if (generation !== requestGeneration.current) return;
            setStatus(nextStatus);
            setRefreshError('');
            confirmedStatusCallback.current?.(nextStatus);
        } catch {
            if (generation !== requestGeneration.current) return;
            setRefreshError(STATUS_REFRESH_ERROR);
        } finally {
            if (generation === requestGeneration.current) {
                activeRequest.current = null;
                setIsRefreshing(false);
                // Keep the existing minimum spin time without overstating aria-busy.
                spinnerTimer.current = setTimeout(() => {
                    closeProgress();
                    spinnerTimer.current = null;
                }, 1000);
            }
        }
    }, [closeProgress, openProgress]);

    useEffect(() => {
        void refreshStatus();
        return () => {
            if (spinnerTimer.current) clearTimeout(spinnerTimer.current);
            requestGeneration.current += 1;
            activeRequest.current = null;
        };
    }, [refreshStatus]);

    // Until the first check comes back (status is still null), show a neutral
    // "…" instead of a scary "No" — the widget isn't reporting a failure yet,
    // it just hasn't checked. After that, report the real Yes/No.
    const connected = status == null
        ? '...'
        : status.available === false
            ? 'Unavailable'
            : (status.connected ?? false) ? 'Yes' : 'No';
    const ftConnected = status == null
        ? '...'
        : status.ft_available === false
            ? 'Unavailable'
            : (status.ft_connected ?? false) ? 'Yes' : 'No';
    return (
        <RuntimeCardFrame
            title='Private API Status'
            headingLevel={3}
            maxWidth='325px'
            busy={isRefreshing}
            error={refreshError}
            focusRef={cardRef}
            dark={true}
            actions={(
                <Tooltip label='Refresh status' withArrow>
                    <ActionIcon
                        type='button'
                        variant='subtle'
                        aria-label='Refresh Private API status'
                        disabled={isRefreshing}
                        onClick={() => void refreshStatus(true)}
                    >
                        <BiRefresh
                            aria-hidden={true}
                            className={showProgress && !reducedMotion
                                ? 'private-api-status-refresh-icon'
                                : undefined}
                        />
                    </ActionIcon>
                </Tooltip>
            )}
            notice={status?.available === false ? (
                <Text role='status' c='orange' fz='sm' mt={8}>
                    Private API helper injection is retired in this build.
                </Text>
            ) : null}
        >
            <List.Item><CardValue label='Messages' value={connected} /></List.Item>
            <List.Item><CardValue label='FaceTime' value={ftConnected} /></List.Item>
        </RuntimeCardFrame>
    );
};

import React from 'react';
import { Box, Text, Checkbox, Button } from '@mantine/core';
import type { KeepAwakeRuntimeState, KeepAwakeRuntimeStatus } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useConfigSaveState } from '../../hooks/UseConfigSaveState';
import { useStatusRead } from '../../hooks/UseStatusRead';
import { setConfig } from '../../slices/ConfigSlice';
import type { ConfigKey } from '../../configContract';
import { KEEP_AWAKE_CHECKBOX_ID } from './FieldIds';

const KEEP_AWAKE_STATUS_POLL_INTERVAL_MS = 5000;
const KEEP_AWAKE_STATUS_ERROR = 'Live keep-awake status is unavailable. Try again.';
const KEEP_AWAKE_RECONCILE_UNCONFIRMED =
    'The keep-awake action was not confirmed. Check the live status before trying again.';
const KEEP_AWAKE_RECONCILE_STATES = new Set<KeepAwakeRuntimeState>([
    'failed',
    'termination_unconfirmed',
    'restart_pending'
]);

const KEEP_AWAKE_STATE_LABELS: Record<KeepAwakeRuntimeState, string> = {
    service_stopped: 'Service stopped',
    disabled: 'Disabled',
    starting: 'Process starting',
    running: 'Process running',
    restart_pending: 'Restart pending',
    stopping: 'Process stopping',
    termination_unconfirmed: 'Process stop unconfirmed',
    failed: 'Process not running'
};

const KEEP_AWAKE_KEYS = ['autoCaffeinate'] as const satisfies readonly ConfigKey[];
// The native confirmation can outlive Settings or the walkthrough, so applying is one action for the
// whole page (see UseAdminAction.ts): coming back cannot open a second prompt or lose the result.
const KEEP_AWAKE_RECONCILE = 'keep-awake-reconcile';

type KeepAwakeStatusFreshness = 'checking' | 'current' | 'stale' | 'unavailable';

const readKeepAwakeStatus = (): Promise<KeepAwakeRuntimeStatus> => adminContractClient.getKeepAwakeStatus();
const reconcileKeepAwake = (): Promise<KeepAwakeRuntimeStatus> => adminContractClient.reconcileKeepAwake();

export interface AutoCaffeinateFieldProps {
    helpText?: string;
}

export const AutoCaffeinateField = ({ helpText }: AutoCaffeinateFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const keepAwake: boolean = useAppSelector(state => state.config.autoCaffeinate) ?? false;
    const keepAwakeConfigured = useAppSelector(state =>
        Object.prototype.hasOwnProperty.call(state.config, 'autoCaffeinate')
    );
    const save = useConfigSaveState(KEEP_AWAKE_KEYS);
    const restoreFocusRef = React.useRef(false);
    const checkboxRef = React.useRef<HTMLInputElement>(null);
    const helpId = React.useId();
    const [reconcileResult, setReconcileResult] = React.useState<'completed' | 'unconfirmed' | null>(null);
    const refreshAfterSaveRef = React.useRef(false);
    const recoveryButtonRef = React.useRef<HTMLButtonElement>(null);
    const statusRefreshButtonRef = React.useRef<HTMLButtonElement>(null);
    const keepAwakeStatusRegionRef = React.useRef<HTMLDivElement | null>(null);
    const restoreRecoveryFocusRef = React.useRef(false);

    const reconcile = useAdminAction(KEEP_AWAKE_RECONCILE, reconcileKeepAwake, {
        // Runs after the field has rendered, so `status` below is set by then.
        onSettled: outcome => {
            if (outcome.ok) {
                status.accept(outcome.result);
                setReconcileResult('completed');
                return;
            }
            setReconcileResult('unconfirmed');
            status.refresh({ quiet: true });
        }
    });
    // No reads while the preference saves or an apply runs; their settlement reads (or brings) the status.
    const status = useStatusRead(readKeepAwakeStatus, {
        pollMs: KEEP_AWAKE_STATUS_POLL_INTERVAL_MS,
        paused: save.pending || reconcile.busy
    });
    const { refresh: refreshStatus, invalidate: invalidateStatus } = status;
    const runtimeStatus = status.value;
    const statusFreshness: KeepAwakeStatusFreshness =
        runtimeStatus === null ? (status.failed ? 'unavailable' : 'checking') : status.fresh ? 'current' : 'stale';
    const reconcileFeedback = reconcile.busy ? 'pending' : reconcileResult;

    React.useEffect(() => {
        if (save.pending) {
            setReconcileResult(null);
            refreshAfterSaveRef.current = true;
            invalidateStatus();
            return;
        }
        if (refreshAfterSaveRef.current && (save.confirmed || save.failed)) {
            refreshAfterSaveRef.current = false;
            refreshStatus({ quiet: true });
        }
    }, [invalidateStatus, refreshStatus, save.confirmed, save.failed, save.pending]);

    React.useEffect(() => {
        if (reconcile.busy || status.pending || !restoreRecoveryFocusRef.current) return;
        restoreRecoveryFocusRef.current = false;
        queueMicrotask(() => {
            if (
                !document.activeElement ||
                document.activeElement === document.body ||
                document.activeElement === recoveryButtonRef.current
            ) {
                (recoveryButtonRef.current ?? statusRefreshButtonRef.current)?.focus();
            }
        });
    }, [reconcile.busy, status.pending]);

    React.useEffect(() => {
        if (save.pending || !restoreFocusRef.current) return;
        restoreFocusRef.current = false;
        if (
            !document.activeElement ||
            document.activeElement === document.body ||
            document.activeElement === checkboxRef.current
        ) {
            checkboxRef.current?.focus();
        }
    }, [save.pending]);

    // pendingNow() and busyNow() also see a save or an apply started earlier in this same event.
    const onKeepAwakeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        if (!keepAwakeConfigured || save.pendingNow() || reconcile.busyNow()) return;
        restoreFocusRef.current = document.activeElement === event.currentTarget;
        setReconcileResult(null);
        refreshAfterSaveRef.current = true;
        invalidateStatus();
        dispatch(setConfig({ name: 'autoCaffeinate', value: event.currentTarget.checked }));
    };

    const refreshLiveStatus = (): void => {
        if (save.pendingNow() || reconcile.busyNow()) return;
        keepAwakeStatusRegionRef.current?.focus({ preventScroll: true });
        refreshStatus();
    };

    const requestReconcile = (event: React.MouseEvent<HTMLButtonElement>): void => {
        if (
            !isAdminRouteBridgeAvailable() ||
            save.pendingNow() ||
            status.pending ||
            statusFreshness !== 'current' ||
            runtimeStatus === null ||
            !KEEP_AWAKE_RECONCILE_STATES.has(runtimeStatus.state)
        )
            return;
        if (!reconcile.start()) return;
        restoreRecoveryFocusRef.current = document.activeElement === event.currentTarget;
        invalidateStatus();
    };

    const adminRouteBridgeAvailable = isAdminRouteBridgeAvailable();
    const hasRecoverableRuntimeStatus = Boolean(
        runtimeStatus && statusFreshness === 'current' && KEEP_AWAKE_RECONCILE_STATES.has(runtimeStatus.state)
    );
    const showRecoveryControl = adminRouteBridgeAvailable && (reconcile.busy || hasRecoverableRuntimeStatus);
    const showDesktopRecoveryNotice = !adminRouteBridgeAvailable && hasRecoverableRuntimeStatus;

    return (
        <Box role="group" aria-label="Keep macOS Awake setting" aria-busy={save.pending || reconcile.busy}>
            <Checkbox
                ref={checkboxRef}
                id={KEEP_AWAKE_CHECKBOX_ID}
                checked={keepAwake}
                disabled={save.pending || reconcile.busy}
                onChange={onKeepAwakeChange}
                label="Keep macOS Awake"
                aria-describedby={helpId}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        This switch saves the keep-awake preference. Live process status is shown separately below.
                    </Text>
                )}
            </Text>
            {save.pending && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving keep-awake preference…
                </Text>
            )}
            {save.confirmed && (
                <Text role="status" aria-live="polite" fz="xs">
                    Keep-awake preference saved.
                </Text>
            )}
            {save.failed && (
                <Text role="alert" fz="xs" c="red">
                    The keep-awake update could not be confirmed. Reload the dashboard to check the saved preference.
                </Text>
            )}
            <Box
                ref={keepAwakeStatusRegionRef}
                mt={8}
                role="region"
                aria-label="Keep-awake runtime status"
                aria-busy={status.pending || reconcile.busy}
                tabIndex={-1}
            >
                <Text fz="xs" fw={500}>
                    Live keep-awake status
                </Text>
                {runtimeStatus === null ? (
                    <Text fz="xs" c={statusFreshness === 'unavailable' ? 'red' : 'dimmed'}>
                        {reconcile.busy
                            ? 'Waiting for the keep-awake action to finish…'
                            : save.pending
                              ? 'Waiting for the preference update before checking live status…'
                              : statusFreshness === 'unavailable'
                                ? status.alert
                                    ? 'No confirmed live keep-awake status is available.'
                                    : KEEP_AWAKE_STATUS_ERROR
                                : 'Checking live keep-awake status…'}
                    </Text>
                ) : (
                    <>
                        <Text fz="xs">
                            Configured preference: {runtimeStatus.configuredEnabled ? 'Enabled' : 'Disabled'}
                        </Text>
                        <Text fz="xs" aria-live="polite" aria-atomic={true}>
                            Observed state: {KEEP_AWAKE_STATE_LABELS[runtimeStatus.state]}
                        </Text>
                    </>
                )}
                {statusFreshness === 'stale' && (
                    <Text fz="xs" c="orange">
                        Status may be out of date. Refresh to try again.
                    </Text>
                )}
                {status.alert && (
                    <Text role="alert" fz="xs" c="red">
                        {KEEP_AWAKE_STATUS_ERROR}
                    </Text>
                )}
                {reconcileFeedback === 'pending' && (
                    <Text fz="xs" aria-live="polite" aria-atomic={true}>
                        Applying the saved keep-awake preference…
                    </Text>
                )}
                {reconcileFeedback === 'completed' && (
                    <Text fz="xs" aria-live="polite" aria-atomic={true}>
                        Apply request completed. Review the observed state.
                    </Text>
                )}
                {reconcileFeedback === 'unconfirmed' && (
                    <Text role="alert" fz="xs" c="red">
                        {KEEP_AWAKE_RECONCILE_UNCONFIRMED}
                    </Text>
                )}
                <Text fz="xs" c="dimmed">
                    “Process running” means Gator observed its supervised keep-awake helper start. It does not
                    independently prove that macOS accepted the keep-awake request or guarantee that the Mac cannot
                    sleep. Closing the lid may still allow sleep.
                </Text>
                <Button
                    ref={statusRefreshButtonRef}
                    type="button"
                    mt={4}
                    size="xs"
                    variant="subtle"
                    disabled={status.pending || save.pending || reconcile.busy}
                    aria-label="Refresh live keep-awake status"
                    onClick={refreshLiveStatus}
                >
                    Refresh live status
                </Button>
                {showRecoveryControl && (
                    <Box mt={4}>
                        <Text fz="xs" c="dimmed">
                            If the observed process is stuck or waiting to restart, apply the saved preference again.
                            Gator will ask for native confirmation before making the attempt.
                        </Text>
                        <Button
                            ref={recoveryButtonRef}
                            type="button"
                            mt={4}
                            size="xs"
                            variant="light"
                            loading={reconcile.busy}
                            disabled={status.pending || save.pending || reconcile.busy}
                            onClick={requestReconcile}
                        >
                            Apply saved preference
                        </Button>
                    </Box>
                )}
                {showDesktopRecoveryNotice && (
                    <Text mt={4} fz="xs" c="dimmed">
                        Open this dashboard in the Gator desktop app to apply the saved preference again.
                    </Text>
                )}
            </Box>
        </Box>
    );
};

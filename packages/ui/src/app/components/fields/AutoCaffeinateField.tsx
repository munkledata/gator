import React from 'react';
import { Box, Text, Checkbox, Button } from '@mantine/core';
import type { KeepAwakeRuntimeState, KeepAwakeRuntimeStatus } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

const KEEP_AWAKE_STATUS_POLL_INTERVAL_MS = 5000;
const KEEP_AWAKE_STATUS_REQUEST_TIMEOUT_MS = 4000;
const KEEP_AWAKE_STATUS_ERROR = 'Live keep-awake status is unavailable. Try again.';
const KEEP_AWAKE_STATUS_TIMEOUT = Symbol('keep-awake-status-timeout');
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

type KeepAwakeStatusFreshness = 'checking' | 'current' | 'stale' | 'unavailable';
type KeepAwakeStatusRefreshReason = 'initial' | 'poll' | 'manual' | 'save-settlement' | 'reconcile-settlement';
type KeepAwakeReconcileFeedback = 'pending' | 'completed' | 'unconfirmed';
type KeepAwakeReconcileOutcome = { kind: 'resolved'; result: KeepAwakeRuntimeStatus } | { kind: 'unconfirmed' };

interface KeepAwakeReconcileTask {
    promise: Promise<KeepAwakeReconcileOutcome>;
}

// The native confirmation can outlive either Settings or the walkthrough. Keep one task for the
// loaded renderer so a route remount cannot open a duplicate prompt or lose an already-settled result.
let activeKeepAwakeReconcileTask: KeepAwakeReconcileTask | null = null;

const acquireKeepAwakeReconcileTask = (): KeepAwakeReconcileTask => {
    if (activeKeepAwakeReconcileTask) return activeKeepAwakeReconcileTask;
    const task: KeepAwakeReconcileTask = {
        promise: Promise.resolve()
            .then(() => adminContractClient.reconcileKeepAwake())
            .then(
                result => ({ kind: 'resolved', result }) as const,
                () => ({ kind: 'unconfirmed' }) as const
            )
    };
    activeKeepAwakeReconcileTask = task;
    return task;
};

const withKeepAwakeStatusDeadline = (request: Promise<KeepAwakeRuntimeStatus>): Promise<KeepAwakeRuntimeStatus> => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(KEEP_AWAKE_STATUS_TIMEOUT), KEEP_AWAKE_STATUS_REQUEST_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]).finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
    });
};

export interface AutoCaffeinateFieldProps {
    helpText?: string;
}

export const AutoCaffeinateField = ({ helpText }: AutoCaffeinateFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const keepAwake: boolean = useAppSelector(state => state.config.auto_caffeinate) ?? false;
    const keepAwakeConfigured = useAppSelector(state =>
        Object.prototype.hasOwnProperty.call(state.config, 'auto_caffeinate')
    );
    const mutationStatus = useAppSelector(state => state.configMutations.auto_caffeinate?.status);
    const savePending = mutationStatus === 'pending';
    const saveAdmissionRef = React.useRef(false);
    const restoreFocusRef = React.useRef(false);
    const checkboxRef = React.useRef<HTMLInputElement>(null);
    const helpId = React.useId();
    const inheritedReconcileTask = React.useRef(activeKeepAwakeReconcileTask).current;
    const [runtimeStatus, setRuntimeStatus] = React.useState<KeepAwakeRuntimeStatus | null>(null);
    const [statusFreshness, setStatusFreshness] = React.useState<KeepAwakeStatusFreshness>('checking');
    const [statusPending, setStatusPending] = React.useState(!savePending && inheritedReconcileTask === null);
    const [announceStatusFailure, setAnnounceStatusFailure] = React.useState(false);
    const [reconcilePending, setReconcilePending] = React.useState(inheritedReconcileTask !== null);
    const [reconcileFeedback, setReconcileFeedback] = React.useState<KeepAwakeReconcileFeedback | null>(
        inheritedReconcileTask ? 'pending' : null
    );
    const runtimeStatusRef = React.useRef<KeepAwakeRuntimeStatus | null>(null);
    const statusMountedRef = React.useRef(false);
    const statusRequestGenerationRef = React.useRef(0);
    const statusActiveGenerationRef = React.useRef<number | null>(null);
    const statusRequestRef = React.useRef<Promise<KeepAwakeRuntimeStatus> | null>(null);
    const statusPollingPausedRef = React.useRef(false);
    const savePendingRef = React.useRef(savePending);
    const refreshAfterSaveRef = React.useRef(false);
    const reconcileTaskRef = React.useRef<KeepAwakeReconcileTask | null>(inheritedReconcileTask);
    const reconcileMountedRef = React.useRef(false);
    const reconcileObservationGenerationRef = React.useRef(0);
    const reconcilePendingRef = React.useRef(reconcilePending);
    const recoveryButtonRef = React.useRef<HTMLButtonElement>(null);
    const statusRefreshButtonRef = React.useRef<HTMLButtonElement>(null);
    const keepAwakeStatusRegionRef = React.useRef<HTMLDivElement | null>(null);
    const restoreRecoveryFocusRef = React.useRef(false);
    savePendingRef.current = savePending;
    reconcilePendingRef.current = reconcilePending;

    const getKeepAwakeStatusRequest = React.useCallback((): Promise<KeepAwakeRuntimeStatus> => {
        const existing = statusRequestRef.current;
        if (existing) return existing;

        const request = withKeepAwakeStatusDeadline(
            Promise.resolve().then(() => adminContractClient.getKeepAwakeStatus())
        );
        statusRequestRef.current = request;
        const clearRequest = (): void => {
            if (statusRequestRef.current === request) statusRequestRef.current = null;
        };
        void request.then(clearRequest, clearRequest);
        return request;
    }, []);

    const acceptRuntimeStatus = React.useCallback((nextStatus: KeepAwakeRuntimeStatus): void => {
        runtimeStatusRef.current = nextStatus;
        statusPollingPausedRef.current = false;
        setRuntimeStatus(nextStatus);
        setStatusFreshness('current');
        setAnnounceStatusFailure(false);
    }, []);

    const refreshRuntimeStatus = React.useCallback(
        (reason: KeepAwakeStatusRefreshReason): void => {
            if (!statusMountedRef.current || savePendingRef.current || reconcilePendingRef.current) return;
            if (reason === 'poll' && statusPollingPausedRef.current) return;
            if (statusActiveGenerationRef.current !== null) return;

            const request = getKeepAwakeStatusRequest();
            if (reason !== 'poll') statusPollingPausedRef.current = false;
            const generation = ++statusRequestGenerationRef.current;
            statusActiveGenerationRef.current = generation;
            if (reason === 'manual') {
                keepAwakeStatusRegionRef.current?.focus({ preventScroll: true });
            }
            setStatusPending(true);
            if (runtimeStatusRef.current === null) setStatusFreshness('checking');
            if (reason === 'initial' || reason === 'manual') setAnnounceStatusFailure(false);

            void request
                .then(nextStatus => {
                    if (!statusMountedRef.current || generation !== statusRequestGenerationRef.current) return;
                    acceptRuntimeStatus(nextStatus);
                })
                .catch(error => {
                    if (!statusMountedRef.current || generation !== statusRequestGenerationRef.current) return;
                    if (error === KEEP_AWAKE_STATUS_TIMEOUT) statusPollingPausedRef.current = true;
                    setStatusFreshness(runtimeStatusRef.current === null ? 'unavailable' : 'stale');
                    if (reason === 'initial' || reason === 'manual') setAnnounceStatusFailure(true);
                })
                .finally(() => {
                    if (statusMountedRef.current && generation === statusRequestGenerationRef.current) {
                        statusActiveGenerationRef.current = null;
                        setStatusPending(false);
                    }
                });
        },
        [acceptRuntimeStatus, getKeepAwakeStatusRequest]
    );

    const invalidateRuntimeStatusRead = React.useCallback((): void => {
        statusRequestGenerationRef.current += 1;
        statusActiveGenerationRef.current = null;
        statusRequestRef.current = null;
        setStatusPending(false);
        setAnnounceStatusFailure(false);
        if (runtimeStatusRef.current !== null) setStatusFreshness('stale');
    }, []);

    const observeReconcileTask = React.useCallback(
        (task: KeepAwakeReconcileTask): void => {
            const observationGeneration = ++reconcileObservationGenerationRef.current;
            reconcileTaskRef.current = task;
            reconcilePendingRef.current = true;
            statusPollingPausedRef.current = true;
            setReconcilePending(true);
            setReconcileFeedback('pending');
            invalidateRuntimeStatusRead();

            void task.promise.then(outcome => {
                if (
                    !reconcileMountedRef.current ||
                    reconcileTaskRef.current !== task ||
                    observationGeneration !== reconcileObservationGenerationRef.current
                )
                    return;

                reconcileTaskRef.current = null;
                if (activeKeepAwakeReconcileTask === task) activeKeepAwakeReconcileTask = null;
                reconcilePendingRef.current = false;
                statusPollingPausedRef.current = false;
                setReconcilePending(false);

                if (outcome.kind === 'resolved') {
                    acceptRuntimeStatus(outcome.result);
                    setReconcileFeedback('completed');
                    return;
                }

                setStatusFreshness(runtimeStatusRef.current === null ? 'unavailable' : 'stale');
                setReconcileFeedback('unconfirmed');
                refreshRuntimeStatus('reconcile-settlement');
            });
        },
        [acceptRuntimeStatus, invalidateRuntimeStatusRead, refreshRuntimeStatus]
    );

    React.useEffect(() => {
        statusMountedRef.current = true;
        refreshRuntimeStatus('initial');
        const intervalId = setInterval(() => refreshRuntimeStatus('poll'), KEEP_AWAKE_STATUS_POLL_INTERVAL_MS);
        return () => {
            clearInterval(intervalId);
            statusMountedRef.current = false;
            statusRequestGenerationRef.current += 1;
            statusActiveGenerationRef.current = null;
        };
    }, [refreshRuntimeStatus]);

    React.useEffect(() => {
        reconcileMountedRef.current = true;
        const task = reconcileTaskRef.current ?? activeKeepAwakeReconcileTask;
        if (task) observeReconcileTask(task);
        return () => {
            reconcileMountedRef.current = false;
            reconcileObservationGenerationRef.current += 1;
        };
    }, [observeReconcileTask]);

    React.useEffect(() => {
        if (savePending) {
            setReconcileFeedback(null);
            refreshAfterSaveRef.current = true;
            invalidateRuntimeStatusRead();
            return;
        }
        if (refreshAfterSaveRef.current && (mutationStatus === 'confirmed' || mutationStatus === 'failed')) {
            refreshAfterSaveRef.current = false;
            statusPollingPausedRef.current = false;
            refreshRuntimeStatus('save-settlement');
        }
    }, [invalidateRuntimeStatusRead, mutationStatus, refreshRuntimeStatus, savePending]);

    React.useEffect(() => {
        if (reconcilePending || statusPending || !restoreRecoveryFocusRef.current) return;
        restoreRecoveryFocusRef.current = false;
        queueMicrotask(() => {
            if (!reconcileMountedRef.current) return;
            if (
                !document.activeElement ||
                document.activeElement === document.body ||
                document.activeElement === recoveryButtonRef.current
            ) {
                (recoveryButtonRef.current ?? statusRefreshButtonRef.current)?.focus();
            }
        });
    }, [reconcilePending, statusPending]);

    React.useEffect(() => {
        if (savePending) return;
        saveAdmissionRef.current = false;
        if (!restoreFocusRef.current) return;
        restoreFocusRef.current = false;
        if (
            !document.activeElement ||
            document.activeElement === document.body ||
            document.activeElement === checkboxRef.current
        ) {
            checkboxRef.current?.focus();
        }
    }, [savePending]);

    const onKeepAwakeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        if (
            !keepAwakeConfigured ||
            saveAdmissionRef.current ||
            savePending ||
            reconcilePendingRef.current ||
            activeKeepAwakeReconcileTask !== null
        )
            return;
        saveAdmissionRef.current = true;
        restoreFocusRef.current = document.activeElement === event.currentTarget;
        setReconcileFeedback(null);
        refreshAfterSaveRef.current = true;
        invalidateRuntimeStatusRead();
        dispatch(setConfig({ name: 'auto_caffeinate', value: event.currentTarget.checked }));
    };

    const requestReconcile = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const currentStatus = runtimeStatusRef.current;
        if (
            !isAdminRouteBridgeAvailable() ||
            !reconcileMountedRef.current ||
            reconcilePendingRef.current ||
            reconcileTaskRef.current ||
            activeKeepAwakeReconcileTask ||
            savePendingRef.current ||
            saveAdmissionRef.current ||
            statusActiveGenerationRef.current !== null ||
            statusFreshness !== 'current' ||
            currentStatus === null ||
            !KEEP_AWAKE_RECONCILE_STATES.has(currentStatus.state)
        )
            return;

        restoreRecoveryFocusRef.current = document.activeElement === event.currentTarget;
        const task = acquireKeepAwakeReconcileTask();
        observeReconcileTask(task);
    };

    const adminRouteBridgeAvailable = isAdminRouteBridgeAvailable();
    const hasRecoverableRuntimeStatus = Boolean(
        runtimeStatus && statusFreshness === 'current' && KEEP_AWAKE_RECONCILE_STATES.has(runtimeStatus.state)
    );
    const showRecoveryControl = adminRouteBridgeAvailable && (reconcilePending || hasRecoverableRuntimeStatus);
    const showDesktopRecoveryNotice = !adminRouteBridgeAvailable && hasRecoverableRuntimeStatus;

    return (
        <Box role="group" aria-label="Keep macOS Awake setting" aria-busy={savePending || reconcilePending}>
            <Checkbox
                ref={checkboxRef}
                id="auto_caffeinate"
                checked={keepAwake}
                disabled={savePending || reconcilePending}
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
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving keep-awake preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Keep-awake preference saved.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The keep-awake update could not be confirmed. Reload the dashboard to check the saved preference.
                </Text>
            )}
            <Box
                ref={keepAwakeStatusRegionRef}
                mt={8}
                role="region"
                aria-label="Keep-awake runtime status"
                aria-busy={statusPending || reconcilePending}
                tabIndex={-1}
            >
                <Text fz="xs" fw={500}>
                    Live keep-awake status
                </Text>
                {runtimeStatus === null ? (
                    <Text fz="xs" c={statusFreshness === 'unavailable' ? 'red' : 'dimmed'}>
                        {reconcilePending
                            ? 'Waiting for the keep-awake action to finish…'
                            : savePending
                              ? 'Waiting for the preference update before checking live status…'
                              : statusFreshness === 'unavailable'
                                ? announceStatusFailure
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
                {announceStatusFailure && (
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
                    disabled={statusPending || savePending || reconcilePending}
                    aria-label="Refresh live keep-awake status"
                    onClick={() => refreshRuntimeStatus('manual')}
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
                            loading={reconcilePending}
                            disabled={statusPending || savePending || reconcilePending}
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

import React from 'react';
import { Box, Button, NativeSelect, Text } from '@mantine/core';
import type { AutoStartRuntimeState, AutoStartRuntimeStatus } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import type { AutoStartMethod } from '../../configContract';
import { useCapability } from '../../capabilities';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

const AUTO_START_STATUS_REQUEST_TIMEOUT_MS = 4000;
const AUTO_START_RECONCILE_POLL_INTERVAL_MS = 500;
const AUTO_START_RECONCILE_MAX_POLLS = 8;
const AUTO_START_STATUS_TIMEOUT = Symbol('auto-start-status-timeout');
const AUTO_START_STATUS_ERROR = 'Auto Start status is unavailable. Try again.';
const AUTO_START_RECONCILE_UNCONFIRMED =
    'The Auto Start action was not confirmed. Refresh the latest status before trying again.';

const AUTO_START_STATE_LABELS: Record<AutoStartRuntimeState, string> = {
    not_reconciled: 'No reconciliation has completed in this daemon session',
    reconciling: 'Applying the saved preference',
    enabled_next_login: 'Startup file created for the next login',
    disabled_next_login: 'Startup file absent for the next login',
    program_unavailable: 'Gator app path unavailable; startup file not created',
    failed: 'Latest startup-file update failed',
    outcome_unconfirmed: 'Latest startup-file update outcome unconfirmed'
};

type AutoStartStatusFreshness = 'checking' | 'current' | 'stale' | 'unavailable';
type AutoStartStatusRefreshReason = 'initial' | 'manual' | 'save-settlement' | 'reconcile-recovery' | 'reconcile-poll';
type AutoStartReconcileFeedback = 'pending' | 'completed' | 'unconfirmed';

const autoStartMethodLabel = (method: AutoStartMethod | null): string => {
    if (method === 'login-item') return 'Start on Login';
    if (method === 'unset') return 'Do Not Auto Start';
    return 'Not reconciled yet';
};

const withAutoStartStatusDeadline = (request: Promise<AutoStartRuntimeStatus>): Promise<AutoStartRuntimeStatus> => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(AUTO_START_STATUS_TIMEOUT), AUTO_START_STATUS_REQUEST_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]).finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
    });
};

export interface AutoStartMethodFieldProps {
    helpText?: string;
}

export const AutoStartMethodField = ({ helpText }: AutoStartMethodFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const {
        status: autoStartCapabilityStatus,
        capability: autoStartCapability,
        available: autoStartCapabilityAvailable
    } = useCapability('system.auto_start');
    const autoStartMethod = useAppSelector(state => state.config.auto_start_method ?? 'unset');
    const autoStartConfigured = useAppSelector(state =>
        Object.prototype.hasOwnProperty.call(state.config, 'auto_start_method')
    );
    const mutationStatus = useAppSelector(state => state.configMutations.auto_start_method?.status);
    const adminRouteBridgeAvailable = isAdminRouteBridgeAvailable();
    const canEnableAutoStart = autoStartCapabilityAvailable && adminRouteBridgeAvailable;
    const canReconcileSavedPreference =
        adminRouteBridgeAvailable && (autoStartMethod === 'unset' || autoStartCapabilityAvailable);
    const [selectionPending, setSelectionPending] = React.useState(false);
    const [runtimeStatus, setRuntimeStatus] = React.useState<AutoStartRuntimeStatus | null>(null);
    const [statusFreshness, setStatusFreshness] = React.useState<AutoStartStatusFreshness>('checking');
    const [statusPending, setStatusPending] = React.useState(true);
    const [announceStatusFailure, setAnnounceStatusFailure] = React.useState(false);
    const [reconcilePending, setReconcilePending] = React.useState(false);
    const [reconcileFeedback, setReconcileFeedback] = React.useState<AutoStartReconcileFeedback | null>(null);
    const mountedRef = React.useRef(false);
    const runtimeStatusRef = React.useRef<AutoStartRuntimeStatus | null>(null);
    const statusRequestRef = React.useRef<Promise<AutoStartRuntimeStatus> | null>(null);
    const statusGenerationRef = React.useRef(0);
    const observedSavePendingRef = React.useRef(false);
    const selectionAdmissionRef = React.useRef(false);
    const reconcileAdmissionRef = React.useRef(false);
    const reconcilePollAttemptsRef = React.useRef(0);
    const autoStartStatusRegionRef = React.useRef<HTMLDivElement | null>(null);
    const autoStartMethodSelectRef = React.useRef<HTMLSelectElement | null>(null);
    const restoreSelectionFocusRef = React.useRef(false);

    const acceptRuntimeStatus = React.useCallback((nextStatus: AutoStartRuntimeStatus): void => {
        runtimeStatusRef.current = nextStatus;
        setRuntimeStatus(nextStatus);
        setStatusFreshness('current');
        setAnnounceStatusFailure(false);
    }, []);

    const getRuntimeStatusRequest = React.useCallback((): Promise<AutoStartRuntimeStatus> => {
        const existing = statusRequestRef.current;
        if (existing) return existing;

        const request = withAutoStartStatusDeadline(
            Promise.resolve().then(() => adminContractClient.getAutoStartStatus())
        );
        statusRequestRef.current = request;
        const clearRequest = (): void => {
            if (statusRequestRef.current === request) statusRequestRef.current = null;
        };
        void request.then(clearRequest, clearRequest);
        return request;
    }, []);

    const invalidateRuntimeStatusRead = React.useCallback((): void => {
        statusGenerationRef.current += 1;
        statusRequestRef.current = null;
        reconcilePollAttemptsRef.current = 0;
        setStatusPending(false);
        setAnnounceStatusFailure(false);
        if (runtimeStatusRef.current !== null) setStatusFreshness('stale');
    }, []);

    const refreshRuntimeStatus = React.useCallback(
        (reason: AutoStartStatusRefreshReason): void => {
            if (!mountedRef.current) return;
            if (
                reason === 'manual' &&
                (statusRequestRef.current || selectionAdmissionRef.current || reconcileAdmissionRef.current)
            )
                return;
            const request = getRuntimeStatusRequest();
            if (reason === 'manual') {
                autoStartStatusRegionRef.current?.focus({ preventScroll: true });
            }
            if (reason !== 'reconcile-poll') reconcilePollAttemptsRef.current = 0;
            const generation = ++statusGenerationRef.current;
            setStatusPending(true);
            if (runtimeStatusRef.current === null) setStatusFreshness('checking');
            if (reason === 'initial' || reason === 'manual') setAnnounceStatusFailure(false);

            void request
                .then(nextStatus => {
                    if (!mountedRef.current || generation !== statusGenerationRef.current) return;
                    acceptRuntimeStatus(nextStatus);
                })
                .catch(() => {
                    if (!mountedRef.current || generation !== statusGenerationRef.current) return;
                    setStatusFreshness(runtimeStatusRef.current === null ? 'unavailable' : 'stale');
                    setAnnounceStatusFailure(true);
                })
                .finally(() => {
                    if (mountedRef.current && generation === statusGenerationRef.current) {
                        setStatusPending(false);
                    }
                });
        },
        [acceptRuntimeStatus, getRuntimeStatusRequest]
    );

    React.useEffect(() => {
        mountedRef.current = true;
        refreshRuntimeStatus('initial');
        return () => {
            mountedRef.current = false;
            statusGenerationRef.current += 1;
        };
    }, [refreshRuntimeStatus]);

    React.useEffect(() => {
        if (mutationStatus === 'pending') {
            observedSavePendingRef.current = true;
            setReconcileFeedback(null);
            invalidateRuntimeStatusRead();
            return;
        }
        if (
            (observedSavePendingRef.current || selectionPending) &&
            (mutationStatus === 'confirmed' || mutationStatus === 'failed')
        ) {
            observedSavePendingRef.current = false;
            selectionAdmissionRef.current = false;
            setSelectionPending(false);
            refreshRuntimeStatus('save-settlement');
        }
    }, [invalidateRuntimeStatusRead, mutationStatus, refreshRuntimeStatus, selectionPending]);

    React.useEffect(() => {
        if (selectionPending || mutationStatus === 'pending' || !restoreSelectionFocusRef.current) return;
        restoreSelectionFocusRef.current = false;
        queueMicrotask(() => {
            if (!mountedRef.current) return;
            const activeElement = document.activeElement;
            if (
                !activeElement ||
                activeElement === document.body ||
                activeElement === autoStartMethodSelectRef.current
            ) {
                autoStartMethodSelectRef.current?.focus({ preventScroll: true });
            }
        });
    }, [mutationStatus, selectionPending]);

    React.useEffect(() => {
        if (runtimeStatus?.state !== 'reconciling') {
            reconcilePollAttemptsRef.current = 0;
            return;
        }
        if (
            statusFreshness !== 'current' ||
            statusPending ||
            selectionPending ||
            mutationStatus === 'pending' ||
            reconcilePending
        )
            return;
        if (reconcilePollAttemptsRef.current >= AUTO_START_RECONCILE_MAX_POLLS) {
            setStatusFreshness('stale');
            return;
        }

        reconcilePollAttemptsRef.current += 1;
        const timeoutId = setTimeout(
            () => refreshRuntimeStatus('reconcile-poll'),
            AUTO_START_RECONCILE_POLL_INTERVAL_MS
        );
        return () => clearTimeout(timeoutId);
    }, [
        mutationStatus,
        reconcilePending,
        refreshRuntimeStatus,
        runtimeStatus,
        selectionPending,
        statusFreshness,
        statusPending
    ]);

    const onAutoStartMethodChange = (event: React.ChangeEvent<HTMLSelectElement>): void => {
        const nextMethod = event.currentTarget.value;
        if (
            !adminRouteBridgeAvailable ||
            (nextMethod !== 'unset' && nextMethod !== 'login-item') ||
            (nextMethod === 'login-item' && !canEnableAutoStart) ||
            nextMethod === autoStartMethod ||
            selectionAdmissionRef.current ||
            reconcileAdmissionRef.current
        )
            return;

        selectionAdmissionRef.current = true;
        restoreSelectionFocusRef.current = document.activeElement === autoStartMethodSelectRef.current;
        setSelectionPending(true);
        setReconcileFeedback(null);
        invalidateRuntimeStatusRead();
        dispatch(setConfig({ name: 'auto_start_method', value: nextMethod }));
    };

    const requestReconcile = (): void => {
        if (
            !adminRouteBridgeAvailable ||
            (autoStartMethod === 'login-item' && !autoStartCapabilityAvailable) ||
            !mountedRef.current ||
            !autoStartConfigured ||
            selectionPending ||
            mutationStatus === 'pending' ||
            statusPending ||
            runtimeStatusRef.current?.state === 'reconciling' ||
            reconcileAdmissionRef.current
        )
            return;

        reconcileAdmissionRef.current = true;
        autoStartStatusRegionRef.current?.focus({ preventScroll: true });
        const generation = ++statusGenerationRef.current;
        reconcilePollAttemptsRef.current = 0;
        setStatusPending(false);
        setReconcilePending(true);
        setReconcileFeedback('pending');
        setAnnounceStatusFailure(false);
        if (runtimeStatusRef.current !== null) setStatusFreshness('stale');

        void Promise.resolve()
            .then(() => adminContractClient.reconcileAutoStart())
            .then(nextStatus => {
                if (!mountedRef.current || generation !== statusGenerationRef.current) return;
                acceptRuntimeStatus(nextStatus);
                setReconcileFeedback('completed');
            })
            .catch(() => {
                if (!mountedRef.current || generation !== statusGenerationRef.current) return;
                setStatusFreshness(runtimeStatusRef.current === null ? 'unavailable' : 'stale');
                setReconcileFeedback('unconfirmed');
                refreshRuntimeStatus('reconcile-recovery');
            })
            .finally(() => {
                reconcileAdmissionRef.current = false;
                if (mountedRef.current && generation <= statusGenerationRef.current) {
                    setReconcilePending(false);
                }
            });
    };

    const savePending = selectionPending || mutationStatus === 'pending';
    const statusMethodMismatch = Boolean(
        runtimeStatus && runtimeStatus.configuredMethod !== null && runtimeStatus.configuredMethod !== autoStartMethod
    );

    return (
        <Box role="group" aria-label="Auto Start setting" aria-busy={savePending || reconcilePending}>
            <NativeSelect
                ref={autoStartMethodSelectRef}
                id="auto_start_method"
                label="Auto Start Method"
                description={
                    <>
                        {helpText ??
                            'Choose whether Gator should create a per-user startup file for the next macOS login.'}
                        {!canEnableAutoStart ? (
                            <Text
                                component="span"
                                display="block"
                                c={autoStartCapabilityStatus === 'error' ? 'red' : 'dimmed'}
                                role={autoStartCapabilityStatus === 'error' ? 'alert' : 'status'}
                            >
                                {autoStartCapabilityStatus === 'loading'
                                    ? 'Checking whether Start on Login is available…'
                                    : autoStartCapabilityStatus === 'error'
                                      ? 'Start on Login is unavailable because the capability matrix could not be loaded.'
                                      : autoStartCapability?.availability === 'unavailable'
                                        ? `Start on Login is unavailable on this installation (${autoStartCapability.unavailableReason}).`
                                        : 'Open this dashboard in the packaged Gator desktop app to enable Start on Login.'}
                            </Text>
                        ) : null}
                    </>
                }
                inputWrapperOrder={['label', 'input', 'description']}
                labelProps={{ fw: 500, fz: 'sm', mb: 4 }}
                descriptionProps={{ fz: 'xs', c: 'dimmed' }}
                styles={{ wrapper: { maxWidth: '15em', marginRight: 12 } }}
                value={autoStartMethod}
                disabled={!adminRouteBridgeAvailable || savePending || reconcilePending}
                onChange={onAutoStartMethodChange}
            >
                <option value="unset">Do Not Auto Start</option>
                <option value="login-item" disabled={!canEnableAutoStart}>
                    Start on Login
                </option>
            </NativeSelect>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Auto Start preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && !selectionPending && (
                <Text role="status" aria-live="polite" fz="xs">
                    Auto Start preference saved. Review the latest apply status below.
                </Text>
            )}
            {mutationStatus === 'failed' && !selectionPending && (
                <Text role="alert" fz="xs" c="red">
                    The Auto Start preference could not be confirmed. The previous confirmed choice was restored;
                    refresh the latest status before trying again.
                </Text>
            )}
            <Box
                ref={autoStartStatusRegionRef}
                mt={8}
                role="region"
                aria-label="Auto Start status"
                aria-busy={statusPending || reconcilePending}
                tabIndex={-1}
            >
                <Text fz="xs" fw={500}>
                    Latest Auto Start apply status
                </Text>
                {runtimeStatus === null ? (
                    <Text fz="xs" c={statusFreshness === 'unavailable' ? 'red' : 'dimmed'}>
                        {reconcilePending
                            ? 'Waiting for the Auto Start action to finish…'
                            : statusFreshness === 'unavailable'
                              ? 'No confirmed Auto Start status is available.'
                              : 'Checking Auto Start status…'}
                    </Text>
                ) : (
                    <>
                        <Text fz="xs">
                            Latest attempt preference: {autoStartMethodLabel(runtimeStatus.configuredMethod)}
                        </Text>
                        <Text fz="xs" aria-live="polite" aria-atomic={true}>
                            Latest attempt: {AUTO_START_STATE_LABELS[runtimeStatus.state]}
                        </Text>
                    </>
                )}
                {statusMethodMismatch && statusFreshness === 'current' && (
                    <Text fz="xs" c="orange">
                        The latest attempt used a different preference than the one currently shown above.
                    </Text>
                )}
                {statusFreshness === 'stale' && (
                    <Text fz="xs" c="orange">
                        Status may be out of date. Refresh before relying on it.
                    </Text>
                )}
                {announceStatusFailure && (
                    <Text role="alert" fz="xs" c="red">
                        {AUTO_START_STATUS_ERROR}
                    </Text>
                )}
                {reconcileFeedback === 'pending' && (
                    <Text fz="xs" aria-live="polite" aria-atomic={true}>
                        Applying the saved Auto Start preference…
                    </Text>
                )}
                {reconcileFeedback === 'completed' && (
                    <Text fz="xs" aria-live="polite" aria-atomic={true}>
                        Apply request completed. Review the latest attempt above.
                    </Text>
                )}
                {reconcileFeedback === 'unconfirmed' && (
                    <Text role="alert" fz="xs" c="red">
                        {AUTO_START_RECONCILE_UNCONFIRMED}
                    </Text>
                )}
                <Text fz="xs" c="dimmed">
                    A successful status means Gator created or removed its per-user startup file for the next login. It
                    does not start or stop Gator now, prove that launchd accepted the file, or guarantee a future
                    launch.
                </Text>
                <Button
                    type="button"
                    mt={4}
                    size="xs"
                    variant="subtle"
                    disabled={statusPending || savePending || reconcilePending}
                    aria-label="Refresh Auto Start status"
                    onClick={() => refreshRuntimeStatus('manual')}
                >
                    Refresh status
                </Button>
                {adminRouteBridgeAvailable ? (
                    <Button
                        type="button"
                        mt={4}
                        ml={4}
                        size="xs"
                        variant="light"
                        loading={reconcilePending}
                        disabled={
                            !canReconcileSavedPreference ||
                            !autoStartConfigured ||
                            statusPending ||
                            savePending ||
                            reconcilePending ||
                            runtimeStatus?.state === 'reconciling'
                        }
                        onClick={requestReconcile}
                    >
                        Apply saved preference
                    </Button>
                ) : (
                    <Text mt={4} fz="xs" c="dimmed">
                        Open this dashboard in the Gator desktop app to apply the saved preference again.
                    </Text>
                )}
                {adminRouteBridgeAvailable && !canReconcileSavedPreference ? (
                    <Text mt={4} fz="xs" c="dimmed">
                        The saved Start on Login preference cannot be reapplied on this installation. Choose Do Not Auto
                        Start to remove Gator&apos;s startup file.
                    </Text>
                ) : null}
            </Box>
        </Box>
    );
};

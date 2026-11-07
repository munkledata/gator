import React from 'react';
import { Box, Button, NativeSelect, Text } from '@mantine/core';
import type { AutoStartRuntimeState, AutoStartRuntimeStatus } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import type { AutoStartMethod, ConfigKey } from '../../configContract';
import { useCapability } from '../../capabilities';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useConfigSaveState } from '../../hooks/UseConfigSaveState';
import { useStatusRead } from '../../hooks/UseStatusRead';
import { setConfig } from '../../slices/ConfigSlice';

const AUTO_START_RECONCILE_POLL_INTERVAL_MS = 500;
const AUTO_START_RECONCILE_MAX_POLLS = 8;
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

const AUTO_START_KEYS = ['autoStartMethod'] as const satisfies readonly ConfigKey[];
// The native confirmation can outlive Settings or the walkthrough, so applying is one action for the
// whole page (see UseAdminAction.ts): coming back cannot open a second prompt or lose the result.
const AUTO_START_RECONCILE = 'auto-start-reconcile';

type AutoStartStatusFreshness = 'checking' | 'current' | 'stale' | 'unavailable';

const autoStartMethodLabel = (method: AutoStartMethod | null): string => {
    if (method === 'login-item') return 'Start on Login';
    if (method === 'unset') return 'Do Not Auto Start';
    return 'Not reconciled yet';
};

const readAutoStartStatus = (): Promise<AutoStartRuntimeStatus> => adminContractClient.getAutoStartStatus();
const reconcileAutoStart = (): Promise<AutoStartRuntimeStatus> => adminContractClient.reconcileAutoStart();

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
    const autoStartMethod = useAppSelector(state => state.config.autoStartMethod ?? 'unset');
    const autoStartConfigured = useAppSelector(state =>
        Object.prototype.hasOwnProperty.call(state.config, 'autoStartMethod')
    );
    const save = useConfigSaveState(AUTO_START_KEYS);
    const adminRouteBridgeAvailable = isAdminRouteBridgeAvailable();
    const canEnableAutoStart = autoStartCapabilityAvailable && adminRouteBridgeAvailable;
    const canReconcileSavedPreference =
        adminRouteBridgeAvailable && (autoStartMethod === 'unset' || autoStartCapabilityAvailable);
    const [reconcileResult, setReconcileResult] = React.useState<'completed' | 'unconfirmed' | null>(null);
    const refreshAfterSaveRef = React.useRef(false);
    const reconcilePollAttemptsRef = React.useRef(0);
    const autoStartStatusRegionRef = React.useRef<HTMLDivElement | null>(null);
    const autoStartMethodSelectRef = React.useRef<HTMLSelectElement | null>(null);
    const restoreSelectionFocusRef = React.useRef(false);

    const reconcile = useAdminAction(AUTO_START_RECONCILE, reconcileAutoStart, {
        // Runs after the field has rendered, so `status` below is set by then.
        onSettled: outcome => {
            if (outcome.ok) {
                status.accept(outcome.result);
                setReconcileResult('completed');
                return;
            }
            setReconcileResult('unconfirmed');
            reconcilePollAttemptsRef.current = 0;
            status.refresh();
        }
    });
    // No reads while the preference saves or an apply runs; their settlement reads (or brings) the status.
    const status = useStatusRead(readAutoStartStatus, { paused: save.pending || reconcile.busy });
    const { refresh: refreshStatus, invalidate: invalidateStatus } = status;
    const runtimeStatus = status.value;
    const statusFreshness: AutoStartStatusFreshness =
        runtimeStatus === null ? (status.failed ? 'unavailable' : 'checking') : status.fresh ? 'current' : 'stale';
    const reconcileFeedback = reconcile.busy ? 'pending' : reconcileResult;

    React.useEffect(() => {
        if (save.pending) {
            refreshAfterSaveRef.current = true;
            setReconcileResult(null);
            reconcilePollAttemptsRef.current = 0;
            invalidateStatus();
            return;
        }
        if (refreshAfterSaveRef.current && (save.confirmed || save.failed)) {
            refreshAfterSaveRef.current = false;
            reconcilePollAttemptsRef.current = 0;
            refreshStatus();
        }
    }, [invalidateStatus, refreshStatus, save.confirmed, save.failed, save.pending]);

    React.useEffect(() => {
        if (save.pending || !restoreSelectionFocusRef.current) return;
        restoreSelectionFocusRef.current = false;
        queueMicrotask(() => {
            const activeElement = document.activeElement;
            if (
                !activeElement ||
                activeElement === document.body ||
                activeElement === autoStartMethodSelectRef.current
            ) {
                autoStartMethodSelectRef.current?.focus({ preventScroll: true });
            }
        });
    }, [save.pending]);

    // While the daemon reports "reconciling", read again every 500 ms, at most 8 times in a row.
    React.useEffect(() => {
        if (runtimeStatus?.state !== 'reconciling') {
            reconcilePollAttemptsRef.current = 0;
            return;
        }
        if (statusFreshness !== 'current' || status.pending || save.pending || reconcile.busy) return;
        if (reconcilePollAttemptsRef.current >= AUTO_START_RECONCILE_MAX_POLLS) {
            invalidateStatus();
            return;
        }

        reconcilePollAttemptsRef.current += 1;
        const timeoutId = setTimeout(() => refreshStatus(), AUTO_START_RECONCILE_POLL_INTERVAL_MS);
        return () => clearTimeout(timeoutId);
    }, [
        invalidateStatus,
        reconcile.busy,
        refreshStatus,
        runtimeStatus,
        save.pending,
        status.pending,
        statusFreshness
    ]);

    // pendingNow() and busyNow() also see a save or an apply started earlier in this same event.
    const onAutoStartMethodChange = (event: React.ChangeEvent<HTMLSelectElement>): void => {
        const nextMethod = event.currentTarget.value;
        if (
            !adminRouteBridgeAvailable ||
            (nextMethod !== 'unset' && nextMethod !== 'login-item') ||
            (nextMethod === 'login-item' && !canEnableAutoStart) ||
            nextMethod === autoStartMethod ||
            save.pendingNow() ||
            reconcile.busyNow()
        )
            return;

        restoreSelectionFocusRef.current = document.activeElement === autoStartMethodSelectRef.current;
        refreshAfterSaveRef.current = true;
        setReconcileResult(null);
        reconcilePollAttemptsRef.current = 0;
        invalidateStatus();
        dispatch(setConfig({ name: 'autoStartMethod', value: nextMethod }));
    };

    const refreshAutoStartStatus = (): void => {
        if (save.pendingNow() || reconcile.busyNow()) return;
        autoStartStatusRegionRef.current?.focus({ preventScroll: true });
        reconcilePollAttemptsRef.current = 0;
        refreshStatus();
    };

    const requestReconcile = (): void => {
        if (
            !adminRouteBridgeAvailable ||
            (autoStartMethod === 'login-item' && !autoStartCapabilityAvailable) ||
            !autoStartConfigured ||
            save.pendingNow() ||
            status.pending ||
            runtimeStatus?.state === 'reconciling'
        )
            return;
        if (!reconcile.start()) return;
        autoStartStatusRegionRef.current?.focus({ preventScroll: true });
        reconcilePollAttemptsRef.current = 0;
        invalidateStatus();
    };

    const statusMethodMismatch = Boolean(
        runtimeStatus && runtimeStatus.configuredMethod !== null && runtimeStatus.configuredMethod !== autoStartMethod
    );

    return (
        <Box role="group" aria-label="Auto Start setting" aria-busy={save.pending || reconcile.busy}>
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
                disabled={!adminRouteBridgeAvailable || save.pending || reconcile.busy}
                onChange={onAutoStartMethodChange}
            >
                <option value="unset">Do Not Auto Start</option>
                <option value="login-item" disabled={!canEnableAutoStart}>
                    Start on Login
                </option>
            </NativeSelect>
            {save.pending && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Auto Start preference…
                </Text>
            )}
            {save.confirmed && (
                <Text role="status" aria-live="polite" fz="xs">
                    Auto Start preference saved. Review the latest apply status below.
                </Text>
            )}
            {save.failed && (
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
                aria-busy={status.pending || reconcile.busy}
                tabIndex={-1}
            >
                <Text fz="xs" fw={500}>
                    Latest Auto Start apply status
                </Text>
                {runtimeStatus === null ? (
                    <Text fz="xs" c={statusFreshness === 'unavailable' ? 'red' : 'dimmed'}>
                        {reconcile.busy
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
                {status.alert && (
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
                    disabled={status.pending || save.pending || reconcile.busy}
                    aria-label="Refresh Auto Start status"
                    onClick={refreshAutoStartStatus}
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
                        loading={reconcile.busy}
                        disabled={
                            !canReconcileSavedPreference ||
                            !autoStartConfigured ||
                            status.pending ||
                            save.pending ||
                            reconcile.busy ||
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

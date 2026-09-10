import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { Alert, Box, Stack, Text, Button, Badge, Group, Anchor } from '@mantine/core';
import { getEnv, getFindMyKeysStatus, importFindMyKeys, FindMyKeysStatus } from '../../utils/IpcUtils';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { useCapability } from '../../capabilities';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';

type KeyType = 'LocalStorage' | 'FMIP' | 'FMF';
type LoadState = 'loading' | 'ready' | 'error';

const ENVIRONMENT_ERROR = 'Could not determine whether Find My decryption keys are required. Try again.';
const STATUS_ERROR = 'Could not check Find My decryption key status. Try again.';
const FIND_MY_READ_VISIBLE_TIMEOUT_MS = 4_000;

/**
 * Bound only the visible wait. The physical GET remains observed by Promise.race, but its late
 * settlement cannot resettle this logical request or regain UI authority.
 */
const withFindMyReadVisibleTimeout = async <T,>(read: () => Promise<T>): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const request = Promise.resolve().then(read);
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error()), FIND_MY_READ_VISIBLE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([request, timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

const KEY_LABELS: Record<KeyType, string> = {
    LocalStorage: 'Friend Locations (LocalStorage.key)',
    FMIP: 'Devices & Items (FMIPDataManager.bplist)',
    FMF: 'Friend Names (FMFDataManager.bplist)'
};

const KeyBadge = ({
    label,
    status
}: {
    label: string;
    status?: { present: boolean; valid: boolean };
}): React.JSX.Element => {
    let color = 'red';
    let text = 'Missing';
    if (status?.present && status?.valid) {
        color = 'green';
        text = 'Imported';
    } else if (status?.present && !status?.valid) {
        color = 'orange';
        text = 'Invalid';
    }
    return (
        <Group justify="space-between" w="100%">
            <Text size="sm">{label}</Text>
            <Badge color={color}>{text}</Badge>
        </Group>
    );
};

/**
 * On macOS 14.4+ the Find My location caches are encrypted; reading them needs three keys the user
 * extracts once. This card shows per-key status and imports them from a chosen folder (the daemon
 * validates + copies them into the config dir).
 */
export const FindMyKeysField = (): React.JSX.Element => {
    const {
        status: capabilityStatus,
        capability: keyImportCapability,
        available: keyImportAvailable
    } = useCapability('findmy.key_import');
    const canImportKeys = keyImportAvailable && isAdminRouteBridgeAvailable();
    const [environmentState, setEnvironmentState] = useState<LoadState>('loading');
    const [environmentPending, setEnvironmentPending] = useState(true);
    const [needsKeys, setNeedsKeys] = useState<boolean | null>(null);
    const [statusState, setStatusState] = useState<LoadState>('loading');
    const [statusPending, setStatusPending] = useState(false);
    const [status, setStatus] = useState<FindMyKeysStatus | null>(null);
    const [importing, setImporting] = useState(false);
    const mountedRef = useRef(false);
    const environmentInFlight = useRef(false);
    const statusInFlight = useRef(false);
    const environmentGenerationRef = useRef(0);
    const statusGenerationRef = useRef(0);
    const importInFlight = useRef(false);
    const restoreEnvironmentRetryFocus = useRef(false);
    const restoreStatusRetryFocus = useRef(false);
    const importButtonRef = useRef<HTMLButtonElement>(null);
    const statusRegionRef = useRef<HTMLDivElement | null>(null);
    const headingId = useId();

    const focusRecoveredTarget = useCallback((): void => {
        const candidates = [
            importButtonRef.current,
            document.getElementById('auto_caffeinate'),
            document.getElementById('main-content')
        ];
        for (const candidate of candidates) {
            if (!(candidate instanceof HTMLElement) || candidate.matches(':disabled')) continue;
            candidate.focus({ preventScroll: true });
            if (document.activeElement === candidate) return;
        }
    }, []);

    const refreshStatus = useCallback(async (): Promise<void> => {
        if (!mountedRef.current || statusInFlight.current) return;
        const generation = ++statusGenerationRef.current;
        statusInFlight.current = true;
        setStatusPending(true);
        try {
            const nextStatus = await withFindMyReadVisibleTimeout(() => getFindMyKeysStatus());
            if (!mountedRef.current || generation !== statusGenerationRef.current) return;
            setStatus(nextStatus);
            setStatusState('ready');
        } catch {
            if (!mountedRef.current || generation !== statusGenerationRef.current) return;
            // Retain any last confirmed badges, but mark them as stale instead of inventing
            // three "Missing" results for a request that never completed.
            setStatusState('error');
        } finally {
            if (generation === statusGenerationRef.current) {
                statusInFlight.current = false;
                if (mountedRef.current) setStatusPending(false);
            }
        }
    }, []);

    const refreshEnvironment = useCallback(async (): Promise<void> => {
        if (!mountedRef.current || environmentInFlight.current) return;
        const generation = ++environmentGenerationRef.current;
        environmentInFlight.current = true;
        setEnvironmentPending(true);
        try {
            const result = await withFindMyReadVisibleTimeout(() => getEnv());
            if (!mountedRef.current || generation !== environmentGenerationRef.current) return;
            const required = result.findmyNeedsKeys;
            setNeedsKeys(required);
            setEnvironmentState('ready');
            if (required) await refreshStatus();
        } catch {
            if (!mountedRef.current || generation !== environmentGenerationRef.current) return;
            setNeedsKeys(null);
            setEnvironmentState('error');
        } finally {
            if (generation === environmentGenerationRef.current) {
                environmentInFlight.current = false;
                if (mountedRef.current) setEnvironmentPending(false);
            }
        }
    }, [refreshStatus]);

    useEffect(() => {
        mountedRef.current = true;
        void refreshEnvironment();
        return () => {
            mountedRef.current = false;
        };
    }, [refreshEnvironment]);

    useEffect(() => {
        if (!restoreEnvironmentRetryFocus.current || environmentPending || environmentState !== 'ready') return;

        restoreEnvironmentRetryFocus.current = false;
        focusRecoveredTarget();
    }, [environmentPending, environmentState, focusRecoveredTarget, needsKeys]);

    useEffect(() => {
        if (!restoreStatusRetryFocus.current || statusPending || statusState !== 'ready') return;

        restoreStatusRetryFocus.current = false;
        focusRecoveredTarget();
    }, [focusRecoveredTarget, statusPending, statusState]);

    // Only needed on macOS 14.4+ (where Apple started encrypting the Find My cache).
    if (environmentState === 'loading') {
        return (
            <Box role="region" aria-label="Find My decryption key requirements" aria-busy="true" mt="md">
                <Text role="status" fz="sm" c="dimmed">
                    Checking Find My requirements…
                </Text>
            </Box>
        );
    }

    if (environmentState === 'error') {
        return (
            <Box role="region" aria-labelledby={headingId} aria-busy={environmentPending} mt="md">
                <Text component="h3" id={headingId} fw={600}>
                    Find My Decryption Keys
                </Text>
                <Alert color="red" title="Find My requirements unavailable" role="alert" mt="xs">
                    <Text>{ENVIRONMENT_ERROR}</Text>
                    <Button
                        type="button"
                        size="xs"
                        variant="light"
                        mt="sm"
                        loading={environmentPending}
                        disabled={environmentPending}
                        onClick={() => {
                            restoreEnvironmentRetryFocus.current = true;
                            void refreshEnvironment();
                        }}
                    >
                        Retry requirement check
                    </Button>
                </Alert>
            </Box>
        );
    }

    if (!needsKeys) return <></>;

    const onImport = async (): Promise<void> => {
        if (!canImportKeys || importInFlight.current || statusInFlight.current) return;
        importInFlight.current = true;
        // A deliberate later import supersedes any queued focus restoration from a status retry
        // that has already settled; an in-flight retry was rejected by the guard above.
        restoreStatusRetryFocus.current = false;
        statusRegionRef.current?.focus({ preventScroll: true });
        setImporting(true);
        let wasCanceled = false;
        let failed = false;
        try {
            const { canceled, result } = await importFindMyKeys();
            if (canceled) {
                wasCanceled = true;
                return;
            }
            if (!result) throw new Error('Import returned no result');

            const imported = Object.entries(result)
                .filter(([, v]) => v === 'imported')
                .map(([k]) => k);
            const notImported = Object.entries(result).filter(([, v]) => v !== 'imported');

            if (imported.length > 0) {
                showSuccessToast({ description: `Imported ${imported.length} Find My key(s): ${imported.join(', ')}` });
            }
            if (notImported.length > 0) {
                showErrorToast({
                    description: `Could not import: ${notImported.map(([k, v]) => `${k} (${v})`).join(', ')}`
                });
            }
        } catch {
            failed = true;
        } finally {
            if (!wasCanceled) await refreshStatus();
            if (failed) showErrorToast({ description: 'Failed to import Find My keys. Try again.' });
            importInFlight.current = false;
            setImporting(false);
        }
    };

    return (
        <Box
            ref={statusRegionRef}
            role="region"
            aria-labelledby={headingId}
            aria-busy={environmentPending || statusPending || importing}
            mt="md"
            tabIndex={-1}
        >
            <Text component="h3" id={headingId} fw={600}>
                Find My Decryption Keys
            </Text>
            {statusState === 'loading' ? (
                <Text role="status" fz="sm" c="dimmed" mt="xs">
                    Checking Find My key status…
                </Text>
            ) : null}
            {statusState === 'error' ? (
                <Alert color="red" title="Find My key status unavailable" role="alert" mt="xs">
                    <Text>{STATUS_ERROR}</Text>
                    <Button
                        type="button"
                        size="xs"
                        variant="light"
                        mt="sm"
                        loading={statusPending}
                        disabled={statusPending || importing}
                        onClick={() => {
                            if (importInFlight.current || statusInFlight.current) return;
                            restoreStatusRetryFocus.current = true;
                            void refreshStatus();
                        }}
                    >
                        Retry key status check
                    </Button>
                </Alert>
            ) : null}
            {status ? (
                <Stack gap={4} maw="32em" mt="xs">
                    <KeyBadge label={KEY_LABELS.LocalStorage} status={status.LocalStorage} />
                    <KeyBadge label={KEY_LABELS.FMIP} status={status.FMIP} />
                    <KeyBadge label={KEY_LABELS.FMF} status={status.FMF} />
                </Stack>
            ) : null}
            {canImportKeys ? (
                <Button
                    ref={importButtonRef}
                    type="button"
                    size="xs"
                    mt="sm"
                    loading={importing}
                    disabled={statusPending || importing}
                    onClick={() => void onImport()}
                >
                    Import Keys from Folder
                </Button>
            ) : (
                <Text role={capabilityStatus === 'error' ? 'alert' : 'status'} size="sm" c="dimmed" mt="sm">
                    {capabilityStatus === 'loading'
                        ? 'Checking whether local key import is available…'
                        : capabilityStatus === 'error'
                          ? 'Key import is unavailable because the capability matrix could not be loaded.'
                          : keyImportCapability?.availability === 'unavailable'
                            ? `Key import is unavailable on this installation (${keyImportCapability.unavailableReason}).`
                            : 'Open this dashboard in the Gator desktop app to import keys from a folder.'}
                </Text>
            )}
            <Text size="sm" c="dimmed" mt="sm" maw="40em">
                On macOS 14.4+, Apple encrypts the Find My location cache. Gator needs the three decryption keys to read
                device and friend locations without code injection. Extract them with{' '}
                <Anchor href="https://github.com/manonstreet/findmy-key-extractor" target="_blank">
                    findmy-key-extractor
                </Anchor>
                , then select Import Keys from Folder above and choose the generated <b>keys</b> folder. The keys are
                stable across reboots, so you only need to import them once.
            </Text>
        </Box>
    );
};

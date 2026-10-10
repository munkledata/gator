import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
    Box,
    Text,
    Stack,
    Group,
    Button,
    Badge,
    Divider,
    TextInput,
    Anchor,
    Alert,
    Loader,
    List
} from '@mantine/core';
import { DropZone } from '../DropZone';
import { readFile } from '../../utils/GenericUtils';
import {
    FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES,
    parseFcmServiceAccountFile
} from '../../utils/FcmUtils';
import { saveFcmServiceAccount, clearFcmConfiguration } from '../../actions/FcmActions';
import {
    getFcmStatus,
    FcmStatus,
    setFcmOAuthClient,
    startFirebaseSetup,
    getFirebaseSetupStatus,
    openExternalUrl,
    FirebaseSetupState
} from '../../utils/IpcUtils';
import { showErrorToast } from '../../utils/ToastUtils';
import { onEvent, offEvent } from 'lib/apiClient';
import { AdminDashboardEvents, parseFirebaseSetupState } from '@bluebubbles/admin-contract';

const AUTOMATIC_SETUP_START_FAILED_MESSAGE = 'Automatic Firebase setup could not be started. Try again.';
const AUTOMATIC_SETUP_FAILED_MESSAGE = 'Automatic Firebase setup failed. Try again.';
const FCM_STATUS_LOAD_FAILED_MESSAGE = 'Firebase configuration status could not be loaded. Try again.';
const FIREBASE_SETUP_STATUS_LOAD_FAILED_MESSAGE = 'Automatic Firebase setup status could not be loaded. Try again.';
export const FCM_READ_VISIBLE_TIMEOUT_MS = 4_000;
const FCM_READ_VISIBLE_TIMEOUT = new Error('FCM read visible timeout');

/** Release read-only UI state without retrying or pretending the physical request was cancelled. */
const withFcmReadVisibleTimeout = async <T,>(request: Promise<T>): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            request,
            new Promise<never>((_resolve, reject) => {
                timeoutId = setTimeout(() => reject(FCM_READ_VISIBLE_TIMEOUT), FCM_READ_VISIBLE_TIMEOUT_MS);
            })
        ]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

type StatusReadState = 'loading' | 'ready' | 'error';

/**
 * Firebase setup, shared by the Notifications settings page and the walkthrough.
 * Phones accept pushes only from the Firebase project their app was built with, so the
 * supported path is manual: upload that project's service-account JSON (Firebase console →
 * Project settings → Service accounts → Generate new private key). Automatic setup (sign
 * into Google with your own OAuth client) creates a project named "Gator" or reuses one
 * with that name; it helps only if the phone app was built from that project, and it
 * replaces a saved service account. Both paths end with the same stored service account
 * that drives FCM HTTP v1.
 */
export const FcmServiceAccountField = (): React.JSX.Element => {
    const [status, setStatus] = useState<FcmStatus | null>(null);
    const [setup, setSetup] = useState<FirebaseSetupState | null>(null);
    const [statusReadState, setStatusReadState] = useState<StatusReadState>('loading');
    const [setupReadState, setSetupReadState] = useState<StatusReadState>('loading');
    const [statusPending, setStatusPending] = useState(true);
    const [setupPending, setSetupPending] = useState(true);
    const [loadErrorVersion, setLoadErrorVersion] = useState(0);
    const [clientId, setClientId] = useState('');
    const [clientSecret, setClientSecret] = useState('');
    const [savingClient, setSavingClient] = useState(false);
    const [clearing, setClearing] = useState(false);
    const [editingClient, setEditingClient] = useState(false);

    // Manual upload state
    const [isDragging, setDragging] = useState(false);
    const [loading, setLoading] = useState(false);
    const [uploadError, setUploadError] = useState('');
    const [fileInputFocused, setFileInputFocused] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const dragCounter = useRef(0);
    const uploadInFlight = useRef(false);
    const credentialMutationInFlight = useRef(false);
    const clearInFlight = useRef(false);
    const statusRequestInFlight = useRef(false);
    const setupRequestInFlight = useRef(false);
    const mountedRef = useRef(false);
    const statusGeneration = useRef(0);
    const setupGeneration = useRef(0);
    const loadAlertRef = useRef<HTMLDivElement>(null);
    const configurationRegionRef = useRef<HTMLDivElement | null>(null);
    const clientIdInputRef = useRef<HTMLInputElement>(null);
    const changeClientButtonRef = useRef<HTMLButtonElement>(null);
    const focusOwnershipGenerationRef = useRef(0);
    const activeUploadFocusGenerationRef = useRef<number | null>(null);
    const restoreUploadFocusGenerationRef = useRef<number | null>(null);
    const oauthEditorFocusRequestRef = useRef<{
        generation: number;
        target: 'client-id' | 'change-client';
    } | null>(null);
    const automaticSetupHeadingId = useId();
    const fileInputId = useId();
    const fileDescriptionId = useId();
    const fileErrorId = useId();
    const loadAlertId = useId();

    const refreshStatus = useCallback(async (supersede = false): Promise<void> => {
        if (!mountedRef.current || (statusRequestInFlight.current && !supersede)) return;
        const generation = ++statusGeneration.current;
        statusRequestInFlight.current = true;
        setStatusPending(true);
        try {
            const nextStatus = await withFcmReadVisibleTimeout(getFcmStatus());
            if (!mountedRef.current || generation !== statusGeneration.current) return;
            setStatus(nextStatus);
            setStatusReadState('ready');
        } catch {
            if (!mountedRef.current || generation !== statusGeneration.current) return;
            // Retain the last confirmed configuration rather than inventing an unconfigured state.
            setStatusReadState('error');
            setLoadErrorVersion(version => version + 1);
        } finally {
            if (generation === statusGeneration.current) {
                statusRequestInFlight.current = false;
                if (mountedRef.current) setStatusPending(false);
            }
        }
    }, []);

    const refreshSetupStatus = useCallback(async (): Promise<void> => {
        if (!mountedRef.current || setupRequestInFlight.current) return;
        const generation = ++setupGeneration.current;
        setupRequestInFlight.current = true;
        setSetupPending(true);
        try {
            const nextSetup = await withFcmReadVisibleTimeout(getFirebaseSetupStatus());
            if (!mountedRef.current || generation !== setupGeneration.current) return;
            setSetup(nextSetup);
            setSetupReadState('ready');
        } catch {
            if (!mountedRef.current || generation !== setupGeneration.current) return;
            // Retain a last confirmed setup state; arbitrary bridge rejection prose stays private.
            setSetupReadState('error');
            setLoadErrorVersion(version => version + 1);
        } finally {
            if (generation === setupGeneration.current) {
                setupRequestInFlight.current = false;
                if (mountedRef.current) setSetupPending(false);
            }
        }
    }, []);

    const applySetupState = useCallback((nextSetup: FirebaseSetupState): void => {
        if (!mountedRef.current) return;
        // A pushed event or local transition is newer than any setup-status read already in flight.
        setupGeneration.current += 1;
        setupRequestInFlight.current = false;
        setSetup(nextSetup);
        setSetupReadState('ready');
        setSetupPending(false);
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        const handler = (raw: unknown): void => {
            if (!mountedRef.current) return;
            const s = parseFirebaseSetupState(raw);
            if (!s) return;
            applySetupState(s);
            if (s.status === 'completed') void refreshStatus(true);
        };
        onEvent(AdminDashboardEvents.firebaseSetupStatus.name, handler);
        void refreshStatus();
        void refreshSetupStatus();
        return () => {
            mountedRef.current = false;
            offEvent(AdminDashboardEvents.firebaseSetupStatus.name, handler);
            statusGeneration.current += 1;
            setupGeneration.current += 1;
            statusRequestInFlight.current = false;
            setupRequestInFlight.current = false;
            oauthEditorFocusRequestRef.current = null;
        };
    }, [applySetupState, refreshSetupStatus, refreshStatus]);

    useEffect(() => {
        if (loadErrorVersion === 0) return;
        const frame = window.requestAnimationFrame(() => loadAlertRef.current?.focus());
        return () => window.cancelAnimationFrame(frame);
    }, [loadErrorVersion]);

    const readsPending = statusPending || setupPending;
    const readsReady = statusReadState === 'ready' && setupReadState === 'ready';
    const hasConfirmedState = status !== null && setup !== null;
    const hasReadError = statusReadState === 'error' || setupReadState === 'error';
    const busy = setup?.status === 'awaiting-consent' || setup?.status === 'provisioning';
    const credentialMutationBusy = savingClient || loading || clearing;
    const mutationsBlocked = !readsReady || readsPending || busy || credentialMutationBusy;

    useEffect(() => {
        const restoreGeneration = restoreUploadFocusGenerationRef.current;
        if (loading || restoreGeneration === null) return;
        if (mutationsBlocked) {
            if (restoreUploadFocusGenerationRef.current === restoreGeneration) {
                restoreUploadFocusGenerationRef.current = null;
            }
            return;
        }
        restoreUploadFocusGenerationRef.current = null;
        const frame = window.requestAnimationFrame(() => {
            if (focusOwnershipGenerationRef.current !== restoreGeneration) return;
            if (
                uploadInFlight.current ||
                credentialMutationInFlight.current ||
                statusRequestInFlight.current ||
                setupRequestInFlight.current
            ) return;
            const activeElement = document.activeElement;
            if (
                !activeElement ||
                activeElement === document.body ||
                activeElement === configurationRegionRef.current ||
                activeElement === fileInput.current
            ) {
                fileInput.current?.focus({ preventScroll: true });
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [loading, mutationsBlocked]);

    useEffect(() => {
        const request = oauthEditorFocusRequestRef.current;
        if (!request) return;
        oauthEditorFocusRequestRef.current = null;
        if (request.generation !== focusOwnershipGenerationRef.current) return;
        if (
            (request.target === 'client-id' && !editingClient) ||
            (request.target === 'change-client' && editingClient)
        ) return;

        const target = request.target === 'client-id'
            ? clientIdInputRef.current
            : changeClientButtonRef.current;
        if (!target || target.disabled) return;
        const activeElement = document.activeElement;
        if (!activeElement || activeElement === document.body || activeElement === target) {
            target.focus({ preventScroll: true });
        }
    }, [editingClient]);

    const retryFailedReads = (): void => {
        if (statusRequestInFlight.current || setupRequestInFlight.current) return;
        const retryStatus = statusReadState === 'error';
        const retrySetup = setupReadState === 'error';
        if (!retryStatus && !retrySetup) return;
        focusOwnershipGenerationRef.current += 1;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        if (retryStatus) void refreshStatus();
        if (retrySetup) void refreshSetupStatus();
    };

    const reportUploadError = (description: string, showToast = true): void => {
        if (!mountedRef.current) return;
        restoreUploadFocusGenerationRef.current = activeUploadFocusGenerationRef.current;
        setUploadError(description);
        if (showToast) showErrorToast({ id: 'fcm', description });
    };

    const ingest = async (file: File | undefined | null): Promise<void> => {
        if (
            !mountedRef.current ||
            !file ||
            uploadInFlight.current ||
            credentialMutationInFlight.current ||
            mutationsBlocked
        )
            return;
        uploadInFlight.current = true;
        credentialMutationInFlight.current = true;
        const uploadFocusGeneration = ++focusOwnershipGenerationRef.current;
        activeUploadFocusGenerationRef.current = uploadFocusGeneration;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        setUploadError('');
        setLoading(true);

        try {
            if (file.size > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES) {
                reportUploadError('That file is not a valid Firebase service account (need project_id, client_email, private_key).');
                return;
            }

            let text: string;
            try {
                text = await readFile(file);
            } catch {
                reportUploadError('That file could not be read. Choose a readable JSON file and try again.');
                return;
            }
            if (!mountedRef.current) return;

            const serviceAccount = parseFcmServiceAccountFile(text);
            if (!serviceAccount) {
                reportUploadError('That file is not a valid Firebase service account (need project_id, client_email, private_key).');
                return;
            }

            try {
                const ok = await saveFcmServiceAccount(serviceAccount);
                if (!mountedRef.current) return;
                if (ok) {
                    setUploadError('');
                    void refreshStatus(true);
                } else {
                    // The save action already presents the server's safe error toast.
                    reportUploadError('The service account could not be saved. Review the error and try again.', false);
                }
            } catch {
                reportUploadError('The service account could not be saved. Try again.');
            }
        } finally {
            uploadInFlight.current = false;
            credentialMutationInFlight.current = false;
            if (activeUploadFocusGenerationRef.current === uploadFocusGeneration) {
                activeUploadFocusGenerationRef.current = null;
            }
            if (mountedRef.current) setLoading(false);
        }
    };

    const onDrop = (e: React.DragEvent): void => {
        e.preventDefault();
        dragCounter.current = 0;
        setDragging(false);
        void ingest(e.dataTransfer.files?.[0]);
    };

    const openClientEditor = (): void => {
        if (
            editingClient ||
            credentialMutationInFlight.current ||
            statusRequestInFlight.current ||
            setupRequestInFlight.current ||
            mutationsBlocked
        ) return;
        const generation = ++focusOwnershipGenerationRef.current;
        restoreUploadFocusGenerationRef.current = null;
        oauthEditorFocusRequestRef.current = { generation, target: 'client-id' };
        setClientId('');
        setClientSecret('');
        setEditingClient(true);
    };

    const closeClientEditor = (): void => {
        if (
            !editingClient ||
            credentialMutationInFlight.current ||
            statusRequestInFlight.current ||
            setupRequestInFlight.current ||
            mutationsBlocked
        ) return;
        const generation = ++focusOwnershipGenerationRef.current;
        restoreUploadFocusGenerationRef.current = null;
        oauthEditorFocusRequestRef.current = { generation, target: 'change-client' };
        setEditingClient(false);
    };

    const saveClient = async (): Promise<void> => {
        if (!mountedRef.current || !clientId.trim() || credentialMutationInFlight.current || mutationsBlocked) return;
        credentialMutationInFlight.current = true;
        focusOwnershipGenerationRef.current += 1;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        setSavingClient(true);
        try {
            await setFcmOAuthClient(clientId.trim(), clientSecret.trim() || undefined);
            if (!mountedRef.current) return;
            setEditingClient(false);
            void refreshStatus(true);
        } catch {
            if (mountedRef.current) {
                showErrorToast({ id: 'fcm', description: 'The OAuth client could not be saved. Try again.' });
            }
        } finally {
            credentialMutationInFlight.current = false;
            if (mountedRef.current) setSavingClient(false);
        }
    };

    const startAuto = async (): Promise<void> => {
        if (credentialMutationInFlight.current || mutationsBlocked) return;
        credentialMutationInFlight.current = true;
        focusOwnershipGenerationRef.current += 1;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        try {
            applySetupState({ status: 'awaiting-consent', step: 'Opening Google sign-in in your browser…' });
            let res: Awaited<ReturnType<typeof startFirebaseSetup>>;
            try {
                res = await startFirebaseSetup();
            } catch {
                showErrorToast({ id: 'fcm', description: AUTOMATIC_SETUP_START_FAILED_MESSAGE });
                applySetupState({ status: 'idle' });
                return;
            }
            if (!res.success || !res.url) {
                // A failure-shaped success envelope can still carry exception prose from the
                // compatibility dispatcher. Keep that untrusted detail out of the renderer.
                showErrorToast({ id: 'fcm', description: AUTOMATIC_SETUP_START_FAILED_MESSAGE });
                applySetupState({ status: 'idle' });
                return;
            }

            // Firebase setup is already running once startFirebaseSetup returns its consent URL.
            // Electron main only acknowledges that the operating system accepted the URL handoff;
            // it does not confirm browser navigation or Google/FCM completion. Accept only its exact
            // reviewed result. A rejected/malformed bridge response may use window.open solely as a
            // post-start presentation fallback; it must never stand in for starting setup.
            let shellOpenAccepted = false;
            try {
                const openResult = await openExternalUrl(res.url);
                shellOpenAccepted = openResult.success;
            } catch {
                // Fall through to the post-start browser fallback below.
            }
            if (shellOpenAccepted) return;

            let fallbackOpened = false;
            try {
                fallbackOpened = window.open(res.url, '_blank') !== null;
            } catch {
                // Some browser policies throw instead of returning null when a popup is blocked.
            }
            if (!fallbackOpened) {
                showErrorToast({ id: 'fcm', description: AUTOMATIC_SETUP_START_FAILED_MESSAGE });
                applySetupState({ status: 'idle' });
            }
        } finally {
            credentialMutationInFlight.current = false;
        }
    };

    const onClear = async (): Promise<void> => {
        if (!mountedRef.current || clearInFlight.current || credentialMutationInFlight.current || mutationsBlocked)
            return;
        clearInFlight.current = true;
        credentialMutationInFlight.current = true;
        focusOwnershipGenerationRef.current += 1;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        setClearing(true);
        try {
            const ok = await clearFcmConfiguration();
            if (mountedRef.current && ok) void refreshStatus(true);
        } catch {
            if (mountedRef.current) {
                showErrorToast({ id: 'fcm', description: 'Failed to clear Firebase configuration. Try again.' });
            }
        } finally {
            clearInFlight.current = false;
            credentialMutationInFlight.current = false;
            if (mountedRef.current) setClearing(false);
        }
    };

    const configured = status?.configured ?? false;
    const oauthReady = status?.oauthClientConfigured ?? false;
    const showClientForm = !oauthReady || editingClient;

    return (
        <Stack
            ref={configurationRegionRef}
            gap={20}
            role='region'
            aria-label='Firebase Cloud Messaging configuration'
            aria-busy={readsPending || credentialMutationBusy || busy}
            aria-describedby={hasReadError ? loadAlertId : undefined}
            tabIndex={-1}
        >
            {!hasConfirmedState && readsPending ? (
                <Group role='status' aria-live='polite' aria-atomic='true' gap='xs'>
                    <Loader size='sm' />
                    <Text fz='sm'>Checking Firebase configuration and setup status…</Text>
                </Group>
            ) : null}

            {hasReadError ? (
                <Alert
                    id={loadAlertId}
                    ref={loadAlertRef}
                    tabIndex={-1}
                    role='alert'
                    color='red'
                    variant='light'
                    title='Firebase status unavailable'
                >
                    <Stack gap='xs'>
                        {statusReadState === 'error' ? <Text>{FCM_STATUS_LOAD_FAILED_MESSAGE}</Text> : null}
                        {setupReadState === 'error' ? <Text>{FIREBASE_SETUP_STATUS_LOAD_FAILED_MESSAGE}</Text> : null}
                        <Box>
                            <Button
                                type='button'
                                size='xs'
                                variant='light'
                                loading={readsPending}
                                disabled={readsPending}
                                onClick={retryFailedReads}
                            >
                                Retry Firebase status checks
                            </Button>
                        </Box>
                    </Stack>
                </Alert>
            ) : null}

            {hasConfirmedState ? <>
                {configured ? (
                    <Box
                        p={16}
                        style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 'var(--mantine-radius-md)' }}
                    >
                        <Group justify='space-between' align='center'>
                            <Group gap='xs'>
                                <Badge color='green' variant='light'>Configured</Badge>
                                <Stack gap={0}>
                                    <Text fz='sm'><strong>Project:</strong> {status?.projectId ?? '—'}</Text>
                                    <Text fz='xs' c='dimmed'>{status?.clientEmail ?? ''}</Text>
                                </Stack>
                            </Group>
                            <Button
                                type='button'
                                color='red'
                                variant='light'
                                loading={clearing}
                                disabled={mutationsBlocked}
                                onClick={onClear}
                            >
                                Clear
                            </Button>
                        </Group>
                    </Box>
                ) : null}

                {/* Automatic setup */}
                <Box
                    role='region'
                    aria-labelledby={automaticSetupHeadingId}
                    aria-busy={savingClient || busy}
                >
                    <Text component='h2' id={automaticSetupHeadingId} fw={600} mb={4}>Set up automatically</Text>
                    <Text fz='sm' c='dimmed' mb={12}>
                    Sign into Google and Gator creates a project named “Gator” (or reuses one with that name) and a
                    service account in it. Phones accept pushes only from the Firebase project their app was built
                    with, so this works only if your phone app was built from that project; otherwise upload the
                    service account from your app&apos;s own Firebase project below. If a service account is already
                    saved, this replaces it.
                    </Text>

                    {showClientForm ? (
                        <Box
                            p={16}
                            style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 'var(--mantine-radius-md)' }}
                        >
                            <Text fz='sm' mb={8}>
                            One-time: create an OAuth client in the{' '}
                                <Anchor href='https://console.cloud.google.com/apis/credentials' target='_blank'>Google Cloud Console</Anchor>:
                            </Text>
                            <List size='sm' mb={12} spacing={2}>
                                <List.Item><strong>Create Credentials → OAuth client ID</strong></List.Item>
                                <List.Item>Application type: <strong>Desktop app</strong></List.Item>
                                <List.Item>Paste the resulting <strong>Client ID</strong> below</List.Item>
                            </List>
                            <TextInput
                                ref={clientIdInputRef}
                                label='OAuth Client ID'
                                placeholder='xxxxxx. apps.googleusercontent.com'
                                value={clientId}
                                onChange={e => setClientId(e.currentTarget.value)}
                                disabled={mutationsBlocked}
                                mb={8}
                            />
                            <TextInput
                                label='Client Secret (only for "Web application" clients)'
                                placeholder='optional'
                                value={clientSecret}
                                onChange={e => setClientSecret(e.currentTarget.value)}
                                disabled={mutationsBlocked}
                                mb={12}
                            />
                            <Group>
                                <Button type='button' onClick={saveClient} loading={savingClient} disabled={mutationsBlocked || !clientId.trim()}>Save client</Button>
                                {oauthReady ? <Button type='button' variant='subtle' disabled={mutationsBlocked} onClick={closeClientEditor}>Cancel</Button> : null}
                            </Group>
                        </Box>
                    ) : (
                        <Group>
                            <Button type='button' onClick={startAuto} loading={busy} disabled={mutationsBlocked}>
                                {busy ? 'Setting up…' : 'Set up automatically with Google'}
                            </Button>
                            <Button ref={changeClientButtonRef} type='button' variant='subtle' disabled={mutationsBlocked} onClick={openClientEditor}>
                            Change OAuth client
                            </Button>
                        </Group>
                    )}

                    {setup?.status === 'error' ? (
                        <Alert color='red' variant='light' mt={12} title='Setup failed'>
                            {AUTOMATIC_SETUP_FAILED_MESSAGE}
                        </Alert>
                    ) : null}
                </Box>
                {busy ? (
                    <Group role='status' aria-live='polite' aria-atomic='true' gap='xs'>
                        <Loader size='sm' />
                        <Text fz='sm'>{setup.step ?? 'Working…'}</Text>
                    </Group>
                ) : null}

                <Divider label="or upload the service account from your app's Firebase project" labelPosition='center' />

                {/* Manual upload */}
                <Box
                    role='region'
                    aria-label='Manual Firebase service account upload'
                    aria-describedby={fileDescriptionId}
                    aria-busy={loading}
                >
                    <Text component='label' htmlFor={fileInputId} fw={600} mb={4}>
                    Firebase service account JSON
                    </Text>
                    <Text id={fileDescriptionId} fz='sm' c='dimmed' mb={8}>
                    Choose the service-account JSON from the Firebase project your phone app was built with (Firebase
                    console → Project settings → Service accounts → Generate new private key). Its private key is sent
                    only to this server and is never displayed back in the app.
                    </Text>
                    <Box
                        onDragEnter={() => { dragCounter.current += 1; setDragging(true); }}
                        onDragLeave={() => { dragCounter.current -= 1; if (dragCounter.current <= 0) setDragging(false); }}
                        onDragOver={e => e.preventDefault()}
                        onDrop={onDrop}
                        pos='relative'
                        style={{
                            cursor: 'pointer',
                            borderRadius: 'var(--mantine-radius-lg)',
                            outline: fileInputFocused ? '2px solid var(--mantine-primary-color-filled)' : undefined,
                            outlineOffset: 2
                        }}
                    >
                        <DropZone
                            text={loading ? 'Saving…' : 'Drag your service account JSON here, or select this area to browse'}
                            isDragging={isDragging}
                            isLoaded={configured && !loading}
                            loadedText='Service account loaded — select or drop a new file to replace it'
                        />
                        <input
                            id={fileInputId}
                            ref={fileInput}
                            type='file'
                            accept='application/json,.json'
                            disabled={loading || mutationsBlocked}
                            aria-describedby={`${fileDescriptionId}${uploadError ? ` ${fileErrorId}` : ''}`}
                            aria-invalid={uploadError ? true : undefined}
                            style={{
                                position: 'absolute',
                                inset: 0,
                                width: '100%',
                                height: '100%',
                                opacity: 0,
                                cursor: 'pointer'
                            }}
                            onFocus={() => setFileInputFocused(true)}
                            onBlur={() => setFileInputFocused(false)}
                            onChange={e => { void ingest(e.target.files?.[0]); e.target.value = ''; }}
                        />
                    </Box>
                    {uploadError ? (
                        <Text id={fileErrorId} c='red' fz='sm' mt={6}>
                            {uploadError}
                        </Text>
                    ) : null}
                </Box>
            </> : null}
        </Stack>
    );
};

import React, { useEffect, useId, useRef, useState } from 'react';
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
    setFcmOAuthClient,
    startFirebaseSetup,
    getFirebaseSetupStatus,
    openExternalUrl,
    FirebaseSetupState
} from '../../utils/IpcUtils';
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useStatusRead } from '../../hooks/UseStatusRead';
import { showErrorToast } from '../../utils/ToastUtils';
import { onEvent, offEvent } from 'lib/apiClient';
import { AdminDashboardEvents, parseFirebaseSetupState } from '@bluebubbles/admin-contract';

const AUTOMATIC_SETUP_START_FAILED_MESSAGE = 'Automatic Firebase setup could not be started. Try again.';
const AUTOMATIC_SETUP_FAILED_MESSAGE = 'Automatic Firebase setup failed. Try again.';
const FCM_STATUS_LOAD_FAILED_MESSAGE = 'Firebase configuration status could not be loaded. Try again.';
const FIREBASE_SETUP_STATUS_LOAD_FAILED_MESSAGE = 'Automatic Firebase setup status could not be loaded. Try again.';
const INVALID_SERVICE_ACCOUNT_MESSAGE =
    'That file is not a valid Firebase service account (need project_id, client_email, private_key).';
export const FCM_READ_VISIBLE_TIMEOUT_MS = 4_000;
// Shown from the click until the server reports the setup's own progress.
const OPENING_GOOGLE_SIGN_IN: FirebaseSetupState = {
    status: 'awaiting-consent',
    step: 'Opening Google sign-in in your browser…'
};

// Uploading a service account, clearing it, saving the OAuth client and starting automatic setup all
// change the server's Firebase credentials, so they are one action for the whole page (see
// UseAdminAction.ts): one at a time, and coming back to the page cannot start another while one runs.
const FCM_CREDENTIAL_CHANGE = 'fcm-credential-change';

type CredentialChange =
    | { kind: 'upload'; file: File }
    | { kind: 'clear' }
    | { kind: 'oauth-client'; clientId: string; clientSecret: string | undefined }
    | { kind: 'setup' };

/** What an upload found; a save that threw rejects the action instead. */
type UploadResult = 'saved' | 'not-saved' | 'invalid' | 'unreadable';

type CredentialChangeResult =
    | { kind: 'upload'; upload: UploadResult }
    | { kind: 'clear'; cleared: boolean }
    | { kind: 'oauth-client' }
    | { kind: 'setup'; opened: boolean };

// What a change that rejected says, by kind (for an upload: its save threw).
const REJECTED_CHANGE_MESSAGE: Record<CredentialChange['kind'], string> = {
    upload: 'The service account could not be saved. Try again.',
    clear: 'Failed to clear Firebase configuration. Try again.',
    'oauth-client': 'The OAuth client could not be saved. Try again.',
    setup: AUTOMATIC_SETUP_START_FAILED_MESSAGE
};

const uploadServiceAccount = async (file: File): Promise<UploadResult> => {
    if (file.size > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES) return 'invalid';
    let text: string;
    try {
        text = await readFile(file);
    } catch {
        return 'unreadable';
    }
    const serviceAccount = parseFcmServiceAccountFile(text);
    if (!serviceAccount) return 'invalid';
    // saveFcmServiceAccount shows its own toasts.
    return (await saveFcmServiceAccount(serviceAccount)) ? 'saved' : 'not-saved';
};

// Setup runs on the server once it answers with its Google consent URL. Electron main only says whether
// the operating system took the URL; that is the one way to open it (in the desktop app window.open
// hands a URL to the browser but always returns null, so it cannot say whether it worked).
const startSetupInBrowser = async (): Promise<boolean> => {
    const res = await startFirebaseSetup();
    // A failure-shaped answer can carry exception prose from the compatibility dispatcher; it is not shown.
    if (!res.success || !res.url) return false;
    try {
        return (await openExternalUrl(res.url)).success;
    } catch {
        return false;
    }
};

const changeCredentials = async (change: CredentialChange): Promise<CredentialChangeResult> => {
    switch (change.kind) {
        case 'upload':
            return { kind: 'upload', upload: await uploadServiceAccount(change.file) };
        case 'clear':
            // clearFcmConfiguration shows its own toasts.
            return { kind: 'clear', cleared: await clearFcmConfiguration() };
        case 'oauth-client':
            await setFcmOAuthClient(change.clientId, change.clientSecret);
            return { kind: 'oauth-client' };
        case 'setup':
            return { kind: 'setup', opened: await startSetupInBrowser() };
    }
};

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
    const [clientId, setClientId] = useState('');
    const [clientSecret, setClientSecret] = useState('');
    const [editingClient, setEditingClient] = useState(false);

    // Manual upload state
    const [isDragging, setDragging] = useState(false);
    const [uploadError, setUploadError] = useState('');
    const [fileInputFocused, setFileInputFocused] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const dragCounter = useRef(0);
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

    const credentialChange = useAdminAction(FCM_CREDENTIAL_CHANGE, changeCredentials, {
        // Runs after the field has rendered, so the reads below are set by then.
        onSettled: outcome => {
            const [change] = outcome.args;
            const reportUploadError = (description: string, toast: boolean): void => {
                restoreUploadFocusGenerationRef.current = activeUploadFocusGenerationRef.current;
                setUploadError(description);
                if (toast && outcome.announce) showErrorToast({ id: 'fcm', description });
            };
            if (!outcome.ok) {
                if (change.kind === 'upload') {
                    reportUploadError(REJECTED_CHANGE_MESSAGE.upload, true);
                } else if (outcome.announce) {
                    showErrorToast({ id: 'fcm', description: REJECTED_CHANGE_MESSAGE[change.kind] });
                }
                if (change.kind === 'setup') setupRead.accept({ status: 'idle' });
            } else {
                const result = outcome.result;
                if (result.kind === 'upload') {
                    if (result.upload === 'saved') {
                        setUploadError('');
                        rereadStatus();
                    } else if (result.upload === 'not-saved') {
                        // The save action already presents the server's safe error toast.
                        reportUploadError('The service account could not be saved. Review the error and try again.', false);
                    } else {
                        reportUploadError(
                            result.upload === 'unreadable'
                                ? 'That file could not be read. Choose a readable JSON file and try again.'
                                : INVALID_SERVICE_ACCOUNT_MESSAGE,
                            true
                        );
                    }
                } else if (result.kind === 'clear') {
                    if (result.cleared) rereadStatus();
                } else if (result.kind === 'oauth-client') {
                    setEditingClient(false);
                    rereadStatus();
                } else if (!result.opened) {
                    if (outcome.announce) showErrorToast({ id: 'fcm', description: AUTOMATIC_SETUP_START_FAILED_MESSAGE });
                    setupRead.accept({ status: 'idle' });
                }
            }
            if (change.kind === 'upload') activeUploadFocusGenerationRef.current = null;
        }
    });
    const statusRead = useStatusRead(getFcmStatus, { timeoutMs: FCM_READ_VISIBLE_TIMEOUT_MS });
    const setupRead = useStatusRead<FirebaseSetupState>(getFirebaseSetupStatus, {
        timeoutMs: FCM_READ_VISIBLE_TIMEOUT_MS
    });
    const { invalidate: invalidateStatus, refresh: refreshStatus } = statusRead;
    const { accept: acceptSetup } = setupRead;
    const { busyNow: credentialChangeBusyNow } = credentialChange;
    // A change, or a setup that completed, is newer than a status read already sent: read again.
    const rereadStatus = (): void => {
        invalidateStatus();
        refreshStatus();
    };

    useEffect(() => {
        const handler = (raw: unknown): void => {
            const s = parseFirebaseSetupState(raw);
            if (!s) return;
            // A pushed state is newer than any setup-status read already in flight.
            acceptSetup(s);
            if (s.status === 'completed') {
                invalidateStatus();
                refreshStatus();
            }
        };
        onEvent(AdminDashboardEvents.firebaseSetupStatus.name, handler);
        return () => {
            offEvent(AdminDashboardEvents.firebaseSetupStatus.name, handler);
            oauthEditorFocusRequestRef.current = null;
        };
    }, [acceptSetup, invalidateStatus, refreshStatus]);

    // Each failed read moves focus to the alert that says so.
    const readFailed = statusRead.failed || setupRead.failed;
    useEffect(() => {
        if (!readFailed) return;
        const frame = window.requestAnimationFrame(() => loadAlertRef.current?.focus());
        return () => window.cancelAnimationFrame(frame);
    }, [readFailed]);

    const status = statusRead.value;
    const changing = credentialChange.running?.args[0].kind ?? null;
    const readSetup = setupRead.value;
    // While automatic setup is being started, it shows as opening Google sign-in unless the server
    // already reports the setup's own progress (also in a copy of the field shown again meanwhile).
    const setup = changing === 'setup' && readSetup?.status !== 'awaiting-consent' && readSetup?.status !== 'provisioning'
        ? OPENING_GOOGLE_SIGN_IN
        : readSetup;
    const loading = changing === 'upload';
    const clearing = changing === 'clear';
    const savingClient = changing === 'oauth-client';
    // A read that was not quiet failed, until one succeeds (retries are quiet, so the alert stays meanwhile).
    const statusReadFailed = statusRead.alert;
    const setupReadFailed = setupRead.alert;
    const readsPending = statusRead.pending || setupRead.pending;
    const readsReady = status !== null && readSetup !== null && !statusReadFailed && !setupReadFailed;
    const hasConfirmedState = status !== null && readSetup !== null;
    const hasReadError = statusReadFailed || setupReadFailed;
    const busy = setup?.status === 'awaiting-consent' || setup?.status === 'provisioning';
    const credentialMutationBusy = credentialChange.busy;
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
        // A read or change that starts before this frame renders the field blocked, which cancels it.
        const frame = window.requestAnimationFrame(() => {
            if (focusOwnershipGenerationRef.current !== restoreGeneration || credentialChangeBusyNow()) return;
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
    }, [credentialChangeBusyNow, loading, mutationsBlocked]);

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
        if (readsPending) return;
        if (!statusReadFailed && !setupReadFailed) return;
        focusOwnershipGenerationRef.current += 1;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        if (statusReadFailed) statusRead.refresh({ quiet: true });
        if (setupReadFailed) setupRead.refresh({ quiet: true });
    };

    // A change takes the focus to the region; a later one, or a retry, takes it from an earlier change.
    const claimFocusForChange = (): number => {
        const generation = ++focusOwnershipGenerationRef.current;
        restoreUploadFocusGenerationRef.current = null;
        configurationRegionRef.current?.focus({ preventScroll: true });
        return generation;
    };

    // start() refuses while a change runs, also one started earlier in this same event.
    const ingest = (file: File | undefined | null): void => {
        if (!file || mutationsBlocked || !credentialChange.start({ kind: 'upload', file })) return;
        activeUploadFocusGenerationRef.current = claimFocusForChange();
        setUploadError('');
    };

    const onDrop = (e: React.DragEvent): void => {
        e.preventDefault();
        dragCounter.current = 0;
        setDragging(false);
        ingest(e.dataTransfer.files?.[0]);
    };

    const openClientEditor = (): void => {
        if (editingClient || credentialChange.busyNow() || mutationsBlocked) return;
        const generation = ++focusOwnershipGenerationRef.current;
        restoreUploadFocusGenerationRef.current = null;
        oauthEditorFocusRequestRef.current = { generation, target: 'client-id' };
        setClientId('');
        setClientSecret('');
        setEditingClient(true);
    };

    const closeClientEditor = (): void => {
        if (!editingClient || credentialChange.busyNow() || mutationsBlocked) return;
        const generation = ++focusOwnershipGenerationRef.current;
        restoreUploadFocusGenerationRef.current = null;
        oauthEditorFocusRequestRef.current = { generation, target: 'change-client' };
        setEditingClient(false);
    };

    const saveClient = (): void => {
        if (!clientId.trim() || mutationsBlocked) return;
        const change = { kind: 'oauth-client', clientId: clientId.trim(), clientSecret: clientSecret.trim() || undefined } as const;
        if (!credentialChange.start(change)) return;
        claimFocusForChange();
    };

    const startAuto = (): void => {
        if (mutationsBlocked || !credentialChange.start({ kind: 'setup' })) return;
        claimFocusForChange();
        // Newer than any setup-status read already in flight; the server's own progress replaces it.
        setupRead.accept(OPENING_GOOGLE_SIGN_IN);
    };

    const onClear = (): void => {
        if (mutationsBlocked || !credentialChange.start({ kind: 'clear' })) return;
        claimFocusForChange();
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
                        {statusReadFailed ? <Text>{FCM_STATUS_LOAD_FAILED_MESSAGE}</Text> : null}
                        {setupReadFailed ? <Text>{FIREBASE_SETUP_STATUS_LOAD_FAILED_MESSAGE}</Text> : null}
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

                <Divider label="or upload your app's service account" labelPosition='center' />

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
                            onChange={e => { ingest(e.target.files?.[0]); e.target.value = ''; }}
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

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    Box,
    Text,
    Group,
    Button,
    Badge,
    TextInput,
    Code,
    CopyButton,
    Alert
} from '@mantine/core';
import { AiOutlineInfoCircle } from 'app/components/UiIcon';
import {
    getVapidPublicKey,
    generateVapidKeys,
    setWebPushSubject,
    disableWebPush,
    WebPushStatus
} from '../../utils/IpcUtils';
import { showSuccessToast } from '../../utils/ToastUtils';

function isAsciiSpacesOnly(value: string): boolean {
    for (const character of value) {
        if (character !== ' ') return false;
    }
    return true;
}

const STATUS_LOAD_ERROR = (
    'Could not load Web Push status. The displayed details may be stale; retry the status check.'
);
const GENERATE_RELOAD_ERROR = (
    'Web Push keys were generated, but the updated status could not be loaded. ' +
    'The displayed key may be outdated; retry the status check.'
);
const GENERATE_UNCONFIRMED_ERROR = (
    'Key generation did not return confirmation. Current status was reloaded; ' +
    'review the public key before generating again.'
);
const GENERATE_UNCONFIRMED_RELOAD_ERROR = (
    'Key generation did not return confirmation, and current status could not be loaded. ' +
    'Retry the status check before generating again.'
);
const DISABLE_RELOAD_ERROR = (
    'Web Push was disabled, but the updated status could not be loaded. Retry the status check.'
);
const DISABLE_UNCONFIRMED_ERROR = (
    'The disable request did not return confirmation. Current status was reloaded; ' +
    'review it before trying again.'
);
const DISABLE_UNCONFIRMED_RELOAD_ERROR = (
    'The disable request did not return confirmation, and current status could not be loaded. ' +
    'Retry the status check before trying again.'
);
const SUBJECT_RELOAD_ERROR = (
    'The Web Push contact subject was saved, but the updated status could not be loaded. ' +
    'Retry the status check.'
);
const SUBJECT_SAVE_ERROR = (
    'The subject save did not return confirmation. Current status was reloaded; review the value before trying again.'
);
const SUBJECT_UNCONFIRMED_RELOAD_ERROR = (
    'The subject save did not return confirmation, and current status could not be loaded. ' +
    'Retry the status check before editing again.'
);
type WebPushMutation = 'generate' | 'disable' | 'subject';
type WebPushMutationOutcome = {
    mutationConfirmed: boolean;
    statusLoaded: true;
    status: WebPushStatus;
} | {
    mutationConfirmed: boolean;
    statusLoaded: false;
};
type WebPushMutationTask = {
    kind: WebPushMutation;
    previousStatus: WebPushStatus | null;
    pendingSubject: string;
    request: Promise<WebPushMutationOutcome>;
};

// A route mount does not own a physical mutation. Keep the write and its authoritative reread
// together so navigation cannot reopen a second key rotation or another overlapping write.
let webPushMutationTask: WebPushMutationTask | null = null;

const startWebPushMutation = (
    kind: WebPushMutation,
    previousStatus: WebPushStatus | null,
    pendingSubject: string,
    write: () => Promise<unknown>
): WebPushMutationTask => {
    if (webPushMutationTask) return webPushMutationTask;
    const request = Promise.resolve().then(async (): Promise<WebPushMutationOutcome> => {
        let mutationConfirmed = true;
        try {
            await write();
        } catch {
            mutationConfirmed = false;
        }
        try {
            return {
                mutationConfirmed,
                statusLoaded: true,
                status: await getVapidPublicKey()
            };
        } catch {
            return { mutationConfirmed, statusLoaded: false };
        }
    });
    const task = { kind, previousStatus, pendingSubject, request };
    webPushMutationTask = task;
    return task;
};

/**
 * Web Push (VAPID) — optional browser/PWA notifications that don't need Firebase.
 * Generate a VAPID key pair here; a web client subscribes with the public key
 * (applicationServerKey) and registers the subscription via POST /api/v1/devices
 * (provider "webpush"). The server holds the private key; only the public key is shown.
 */
export const WebPushField = (): React.JSX.Element => {
    const inheritedMutationRef = useRef<WebPushMutationTask | null>(webPushMutationTask);
    const [status, setStatus] = useState<WebPushStatus | null>(
        () => inheritedMutationRef.current?.previousStatus ?? null
    );
    const [subject, setSubject] = useState(
        () => inheritedMutationRef.current?.pendingSubject ?? ''
    );
    const [statusState, setStatusState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [activeMutation, setActiveMutation] = useState<WebPushMutation | null>(
        () => inheritedMutationRef.current?.kind ?? null
    );
    const observedMutationRef = useRef<WebPushMutationTask | null>(null);
    const statusRequestRef = useRef<Promise<boolean> | null>(null);
    const statusFailureMessageRef = useRef(STATUS_LOAD_ERROR);
    const mountedRef = useRef(true);
    const webPushRegionRef = useRef<HTMLDivElement | null>(null);
    const [operationError, setOperationError] = useState<string | null>(null);
    const [subjectError, setSubjectError] = useState<string | null>(null);

    const refresh = useCallback((failureMessage?: string, claimFocus = false): Promise<boolean> => {
        if (statusRequestRef.current) return statusRequestRef.current;
        const ownedFailureMessage = failureMessage ?? statusFailureMessageRef.current;

        const request = Promise.resolve().then(async (): Promise<boolean> => {
            try {
                const nextStatus = await getVapidPublicKey();
                if (!mountedRef.current) return false;
                setStatus(nextStatus);
                setSubject(nextStatus.subject ?? '');
                setStatusState('ready');
                statusFailureMessageRef.current = STATUS_LOAD_ERROR;
                return true;
            } catch {
                if (!mountedRef.current) return false;
                // Preserve the last known status and the uncertainty context across every retry.
                setStatusState('error');
                setOperationError(ownedFailureMessage);
                statusFailureMessageRef.current = ownedFailureMessage;
                return false;
            }
        });
        const ownedRequest = request.finally(() => {
            if (statusRequestRef.current === ownedRequest) statusRequestRef.current = null;
        });
        statusRequestRef.current = ownedRequest;
        if (claimFocus) webPushRegionRef.current?.focus({ preventScroll: true });
        if (mountedRef.current) {
            setStatusState('loading');
            setOperationError(null);
        }
        return ownedRequest;
    }, []);

    const observeMutation = useCallback(async (task: WebPushMutationTask): Promise<void> => {
        let applied = false;
        if (mountedRef.current) {
            setActiveMutation(task.kind);
            setStatusState('loading');
            setOperationError(null);
            setSubjectError(null);
        }
        try {
            const outcome = await task.request;
            if (!mountedRef.current) return;
            if (outcome.statusLoaded) {
                setStatus(outcome.status);
                setSubject(outcome.status.subject ?? '');
                setStatusState('ready');
                statusFailureMessageRef.current = STATUS_LOAD_ERROR;
                if (outcome.mutationConfirmed) {
                    if (task.kind === 'generate') {
                        showSuccessToast({ id: 'webpush', description: 'Web Push keys generated.' });
                    }
                } else if (task.kind === 'generate') {
                    setOperationError(GENERATE_UNCONFIRMED_ERROR);
                } else if (task.kind === 'disable') {
                    setOperationError(DISABLE_UNCONFIRMED_ERROR);
                } else {
                    setSubjectError(SUBJECT_SAVE_ERROR);
                }
            } else {
                const failureMessage = task.kind === 'generate'
                    ? outcome.mutationConfirmed ? GENERATE_RELOAD_ERROR : GENERATE_UNCONFIRMED_RELOAD_ERROR
                    : task.kind === 'disable'
                        ? outcome.mutationConfirmed ? DISABLE_RELOAD_ERROR : DISABLE_UNCONFIRMED_RELOAD_ERROR
                        : outcome.mutationConfirmed ? SUBJECT_RELOAD_ERROR : SUBJECT_UNCONFIRMED_RELOAD_ERROR;
                setStatus(task.previousStatus);
                setSubject(task.previousStatus?.subject ?? '');
                setStatusState('error');
                setOperationError(failureMessage);
                statusFailureMessageRef.current = failureMessage;
            }
            applied = true;
        } finally {
            if (applied && webPushMutationTask === task) webPushMutationTask = null;
            if (observedMutationRef.current === task) {
                observedMutationRef.current = null;
                if (mountedRef.current) setActiveMutation(null);
            }
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        // Retain the exact task seen during render so settlement before this effect cannot strand
        // the remounted field in its initial busy state.
        const inheritedMutation = (
            inheritedMutationRef.current ?? webPushMutationTask ?? observedMutationRef.current
        );
        inheritedMutationRef.current = null;
        if (inheritedMutation) {
            if (observedMutationRef.current !== inheritedMutation) {
                observedMutationRef.current = inheritedMutation;
                void observeMutation(inheritedMutation);
            }
        } else {
            void refresh();
        }
        return () => {
            mountedRef.current = false;
        };
    }, [observeMutation, refresh]);

    const beginMutation = (kind: WebPushMutation, write: () => Promise<unknown>): boolean => {
        if (webPushMutationTask) return false;
        const task = startWebPushMutation(kind, status, subject, write);
        webPushRegionRef.current?.focus({ preventScroll: true });
        setActiveMutation(kind);
        setStatusState('loading');
        setOperationError(null);
        setSubjectError(null);
        observedMutationRef.current = task;
        void observeMutation(task);
        return true;
    };

    const generate = (): void => {
        void beginMutation(
            'generate',
            () => generateVapidKeys(isAsciiSpacesOnly(subject) ? undefined : subject)
        );
    };

    const disable = (): void => {
        void beginMutation('disable', disableWebPush);
    };

    const saveSubject = (): void => {
        if (isAsciiSpacesOnly(subject)) return;
        void beginMutation('subject', () => setWebPushSubject(subject));
    };

    const configured = status?.configured ?? false;
    const enabled = configured && status?.enabled === true;
    const mutationPending = activeMutation !== null;
    const subjectDirty = subject !== (status?.subject ?? '');
    const subjectSaveable = !isAsciiSpacesOnly(subject);
    const isBusy = statusState === 'loading' || mutationPending;
    const badgeLabel = statusState === 'loading'
        ? 'Checking status…'
        : statusState === 'error'
            ? 'Status unavailable'
            : !configured
                ? 'Not set up'
                : enabled
                    ? 'Enabled'
                    : 'Disabled — keys retained';
    const badgeColor = statusState === 'error'
        ? 'orange'
        : statusState === 'loading'
            ? 'blue'
            : !configured
                ? 'gray'
                : enabled
                    ? 'green'
                    : 'yellow';

    return (
        <Box
            ref={webPushRegionRef}
            role='region'
            aria-label='Web Push configuration'
            aria-busy={isBusy}
            tabIndex={-1}
        >
            <Group justify='space-between' mb={6}>
                <Text component='h2' fw={600}>Web Push (browser / PWA)</Text>
                <Badge color={badgeColor} variant='light'>{badgeLabel}</Badge>
            </Group>
            <Text fz='sm' c='dimmed' mb={12}>
                Optional. Lets browser / PWA clients receive notifications without Firebase, using VAPID.
                Generate a key pair, then your web client subscribes with the public key below.
            </Text>

            <Box
                role='note'
                mb={12}
                p='md'
                style={{
                    background: 'var(--mantine-color-blue-light)',
                    color: 'var(--mantine-color-blue-light-color)',
                    borderRadius: 'var(--mantine-radius-default)'
                }}
            >
                <Group gap='sm' wrap='nowrap' align='flex-start'>
                    <AiOutlineInfoCircle aria-hidden={true} />
                    <Text fz='sm'>
                        Most people only need Firebase (above). Use Web Push only if you have a browser or PWA client.
                    </Text>
                </Group>
            </Box>

            {operationError ? (
                <Alert color='red' title='Web Push error' mb={12}>
                    <Text>{operationError}</Text>
                    {statusState === 'error' ? (
                        <Button
                            type='button'
                            size='xs'
                            variant='light'
                            mt='sm'
                            onClick={() => void refresh(statusFailureMessageRef.current, true)}
                        >
                            Retry status check
                        </Button>
                    ) : null}
                </Alert>
            ) : null}

            <TextInput
                label='Contact subject (mailto: or https:)'
                placeholder='mailto:you@example.com'
                maw='28em'
                value={subject}
                error={subjectError ?? undefined}
                errorProps={{ role: 'alert' }}
                disabled={statusState !== 'ready' || mutationPending}
                onChange={e => {
                    setSubject(e.currentTarget.value);
                    setSubjectError(null);
                }}
                mb={6}
            />
            <Button
                type='button'
                size='xs'
                variant='light'
                loading={activeMutation === 'subject'}
                disabled={
                    statusState !== 'ready' ||
                    mutationPending ||
                    !subjectDirty ||
                    !subjectSaveable
                }
                onClick={() => void saveSubject()}
                mb={12}
            >
                Save subject
            </Button>
            {subjectDirty && subjectSaveable ? (
                <Text fz='xs' c='dimmed' mb={12} role='status'>
                    Save this subject before disabling Web Push. Generating keys will save it with the new keys.
                </Text>
            ) : subjectDirty ? (
                <Text fz='xs' c='red' mb={12} role='alert'>
                    The contact subject cannot be empty or only spaces. Restore the saved subject or enter a valid value.
                </Text>
            ) : null}

            {configured && status?.publicKey ? (
                <Box mb={12}>
                    <Text fw={500} fz='sm' mb={4}>Public key (applicationServerKey)</Text>
                    <Group align='center' gap={8}>
                        <Code style={{ wordBreak: 'break-all', maxWidth: '34em' }}>{status.publicKey}</Code>
                        <CopyButton value={status.publicKey}>
                            {({ copied, copy }) => (
                                <Button
                                    type='button'
                                    size='xs'
                                    variant='light'
                                    disabled={statusState !== 'ready' || activeMutation === 'generate'}
                                    onClick={copy}
                                >
                                    {copied ? 'Copied' : 'Copy'}
                                </Button>
                            )}
                        </CopyButton>
                    </Group>
                </Box>
            ) : null}

            <Group>
                <Button
                    type='button'
                    loading={activeMutation === 'generate'}
                    disabled={
                        statusState !== 'ready' ||
                        mutationPending ||
                        (subjectDirty && !subjectSaveable)
                    }
                    onClick={() => void generate()}
                >
                    {configured
                        ? enabled
                            ? 'Regenerate keys'
                            : 'Regenerate keys and enable'
                        : 'Generate VAPID keys'}
                </Button>
                {enabled ? (
                    <Button
                        type='button'
                        variant='subtle'
                        color='red'
                        loading={activeMutation === 'disable'}
                        disabled={statusState !== 'ready' || mutationPending || subjectDirty}
                        onClick={() => void disable()}
                    >
                        Disable
                    </Button>
                ) : null}
            </Group>
            {configured ? (
                <Text fz='xs' c='dimmed' mt={8}>
                    {enabled
                        ? 'Regenerating invalidates existing browser subscriptions — clients must re-subscribe.'
                        : (
                            'Web Push delivery is disabled. Regenerating keys will enable it and invalidate ' +
                            'existing browser subscriptions — clients must re-subscribe.'
                        )}
                </Text>
            ) : null}
        </Box>
    );
};

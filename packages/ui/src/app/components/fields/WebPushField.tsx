import React, { useRef, useState } from 'react';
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
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useStatusRead } from '../../hooks/UseStatusRead';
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
const SUBJECT_REQUIRED_ERROR = (
    'The contact subject cannot be empty or only spaces. Restore the saved subject or enter a valid value.'
);
type WebPushMutation = 'generate' | 'disable' | 'subject';
/** `status` is null when the status could not be read again after the write. */
type WebPushWriteOutcome = { mutationConfirmed: boolean; status: WebPushStatus | null };

// Generating keys, disabling and saving the subject are one action for the whole page (see
// UseAdminAction.ts): coming back cannot start a second key rotation or another overlapping write.
const WEB_PUSH_WRITE = 'web-push-write';

const writeWebPush = (kind: WebPushMutation, subject: string): Promise<unknown> => {
    if (kind === 'generate') return generateVapidKeys(isAsciiSpacesOnly(subject) ? undefined : subject);
    if (kind === 'disable') return disableWebPush();
    return setWebPushSubject(subject);
};

// The write and the re-read that shows what it did are one call, so the re-read also happens while the
// page is away. `before`, the status the write started from, only travels with the action: a copy of
// the field shown again meanwhile has read nothing itself.
const writeAndReread = async (
    kind: WebPushMutation,
    _before: WebPushStatus,
    subject: string
): Promise<WebPushWriteOutcome> => {
    let mutationConfirmed = true;
    try {
        await writeWebPush(kind, subject);
    } catch {
        mutationConfirmed = false;
    }
    try {
        return { mutationConfirmed, status: await getVapidPublicKey() };
    } catch {
        return { mutationConfirmed, status: null };
    }
};

/**
 * Web Push (VAPID) — optional browser/PWA notifications that don't need Firebase.
 * Generate a VAPID key pair here; a web client subscribes with the public key
 * (applicationServerKey) and registers the subscription via POST /api/v1/devices
 * (provider "webpush"). The server holds the private key; only the public key is shown.
 */
export const WebPushField = (): React.JSX.Element => {
    const webPushRegionRef = useRef<HTMLDivElement | null>(null);
    // The subject as edited; null shows the saved one.
    const [subjectDraft, setSubjectDraft] = useState<string | null>(null);
    const [subjectError, setSubjectError] = useState<string | null>(null);
    // The write returned no confirmation, though the status was read again.
    const [writeError, setWriteError] = useState<string | null>(null);
    // The write's re-read failed: until a read succeeds, the status from before the write is shown as
    // unavailable and a failed retry repeats this message.
    const [rereadFailure, setRereadFailure] = useState<{ before: WebPushStatus; message: string } | null>(null);

    const write = useAdminAction(WEB_PUSH_WRITE, writeAndReread, {
        // Runs after the field has rendered, so `statusRead` below is set by then.
        onSettled: outcome => {
            const [kind, before] = outcome.args;
            // writeAndReread answers every failure itself; a rejection would mean nothing was confirmed.
            const { mutationConfirmed, status: reread } = outcome.ok
                ? outcome.result
                : { mutationConfirmed: false, status: null };
            setSubjectDraft(null);
            if (reread) {
                statusRead.accept(reread);
                if (mutationConfirmed) {
                    if (kind === 'generate' && outcome.announce) {
                        showSuccessToast({ id: 'webpush', description: 'Web Push keys generated.' });
                    }
                } else if (kind === 'generate') {
                    setWriteError(GENERATE_UNCONFIRMED_ERROR);
                } else if (kind === 'disable') {
                    setWriteError(DISABLE_UNCONFIRMED_ERROR);
                } else {
                    setSubjectError(SUBJECT_SAVE_ERROR);
                }
                return;
            }
            const message = kind === 'generate'
                ? mutationConfirmed ? GENERATE_RELOAD_ERROR : GENERATE_UNCONFIRMED_RELOAD_ERROR
                : kind === 'disable'
                    ? mutationConfirmed ? DISABLE_RELOAD_ERROR : DISABLE_UNCONFIRMED_RELOAD_ERROR
                    : mutationConfirmed ? SUBJECT_RELOAD_ERROR : SUBJECT_UNCONFIRMED_RELOAD_ERROR;
            setRereadFailure({ before, message });
        }
    });
    // No deadline, as before. No first read while a write runs: its own re-read brings the status.
    const statusRead = useStatusRead(getVapidPublicKey, { timeoutMs: null, paused: write.busy });

    const running = write.running;
    // A write's re-read failed and no read has succeeded since.
    const unresolvedReread = rereadFailure && !statusRead.fresh ? rereadFailure : null;
    // While a write runs, and after its re-read failed, the status shown is the one it started from.
    const status = running ? running.args[1] : unresolvedReread?.before ?? statusRead.value;
    const subject = running ? running.args[2] : subjectDraft ?? status?.subject ?? '';
    const activeMutation = running?.args[0] ?? null;
    const statusState: 'loading' | 'ready' | 'error' = running || statusRead.pending
        ? 'loading'
        : statusRead.failed || unresolvedReread
            ? 'error'
            : 'ready';
    const operationError = statusState === 'error'
        ? unresolvedReread?.message ?? STATUS_LOAD_ERROR
        : statusState === 'ready' ? writeError : null;

    const startWrite = (kind: WebPushMutation): void => {
        if (status === null || !write.start(kind, status, subject)) return;
        webPushRegionRef.current?.focus({ preventScroll: true });
        statusRead.invalidate();
        setWriteError(null);
        setSubjectError(null);
        setRereadFailure(null);
    };

    const generate = (): void => startWrite('generate');

    const disable = (): void => startWrite('disable');

    const saveSubject = (): void => {
        if (isAsciiSpacesOnly(subject)) return;
        startWrite('subject');
    };

    const retryStatus = (): void => {
        webPushRegionRef.current?.focus({ preventScroll: true });
        statusRead.refresh();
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
                            onClick={retryStatus}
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
                error={subjectError ?? (subjectDirty && !subjectSaveable ? SUBJECT_REQUIRED_ERROR : undefined)}
                errorProps={{ role: 'alert' }}
                disabled={statusState !== 'ready' || mutationPending}
                onChange={e => {
                    setSubjectDraft(e.currentTarget.value);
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
                onClick={saveSubject}
                mb={12}
            >
                Save subject
            </Button>
            {subjectDirty && subjectSaveable ? (
                <Text fz='xs' c='dimmed' mb={12} role='status'>
                    Save this subject before disabling Web Push. Generating keys will save it with the new keys.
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
                    onClick={generate}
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
                        onClick={disable}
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

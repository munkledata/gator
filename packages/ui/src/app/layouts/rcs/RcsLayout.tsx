import React, { useEffect, useRef, useState } from 'react';
import {
    Box,
    Stack,
    Text,
    Divider,
    Button,
    Textarea,
    Loader,
    Alert,
    Badge,
    Code,
    List,
    Group,
    Flex,
    Table,
} from '@mantine/core';
import type { RcsScheduledRefresh } from '@bluebubbles/admin-contract';
import { AiOutlineInfoCircle, AiOutlineWarning, FaGoogle, FiTrash } from 'app/components/UiIcon';
import { ApiError } from 'lib/apiClient';

import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { PageTitle } from '../../components/PageHeading';
import { showErrorToast, showSuccessToast } from '../../utils/ToastUtils';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { setConfig } from '../../slices/ConfigSlice';
import {
    getRcsStatus,
    getRcsPairStatus,
    startRcsPairing,
    unpairRcs,
    reauthRcsCookies,
    type RcsStatus,
    type RcsPairStatus,
} from '../../actions/RcsActions';

const POLL_MS = 3000;
const PREFERENCE_ERROR = 'The RCS preference was not saved. Review the current status and try again.';
const PREFERENCE_SAVED = 'RCS preference saved. Runtime status will update when the bridge reports its state.';
const UNPAIR_ERROR =
    'The unpair result could not be confirmed. Review the current RCS status and try again if needed.';

type StatusLoadState = 'loading' | 'failed' | 'ready';

const safeActionError = (error: unknown, fallback: string): string =>
    error instanceof ApiError ? error.message : fallback;

const statusAfterPreference = (status: RcsStatus, enabled: boolean): RcsStatus => {
    if (!status.available) return { ...status, enabled };
    if (!enabled) {
        return {
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: 'disabled'
        };
    }
    if (status.enabled) return status;
    return {
        available: true,
        enabled: true,
        running: false,
        paired: false,
        connected: false,
        state: 'starting'
    };
};

/** The Firefox / cURL cookie-capture walkthrough (the documented mautrix Gaia-pairing flow). */
const CookieInstructions = (): React.JSX.Element => (
    <Stack gap="xs">
        <Text fw={600}>How to capture your Google cookies</Text>
        <List type="ordered" spacing="xs" size="sm">
            <List.Item>
                On your phone, open Google Messages → <b>Settings → Device pairing → Google Account pairing</b> and
                leave that screen open.
            </List.Item>
            <List.Item>
                On this Mac, open a <b>Firefox Private Window</b> (Firefox avoids Chrome&apos;s DBSC cookie binding,
                which breaks pairing).
            </List.Item>
            <List.Item>
                Go to <Code>messages.google.com/web</Code> and sign in to the Google account paired with your phone.
            </List.Item>
            <List.Item>
                Open <b>DevTools → Network</b> (F12), select any request to{' '}
                <Code>messages.google.com</Code>, open its context menu with <Code>Shift+F10</Code> (or right-click),
                then choose <b>Copy → Copy as cURL</b>.
            </List.Item>
            <List.Item>Paste it below and select <b>Start pairing</b>.</List.Item>
            <List.Item>
                After the emoji appears and you tap it on the phone, <b>close the Firefox window WITHOUT logging out</b>{' '}
                (logging out invalidates the cookies).
            </List.Item>
        </List>
        <Alert color="yellow" variant="light" icon={<AiOutlineWarning />}>
            The pasted text contains live Google sign-in cookies. Gator sends it only to its RCS bridge on this Mac,
            which uses it to sign in to Google Messages, and it is never written to a log. To stay signed in, Gator
            saves the cookies in a file called <Code>rcs-session.json</Code> in its app-data folder. Only your macOS
            account can open that file, but it is not encrypted: treat every copy or backup of Gator&apos;s app data as
            containing your Google sign-in, and keep FileVault turned on.
        </Alert>
    </Stack>
);

/** The running bridge's status: the only one that carries the phone and the daemon's health fields. */
type RunningRcsStatus = Extract<RcsStatus, { phoneID: string }>;

/** What the daemon's last automatic Firefox cookie refresh did, in plain words. */
const REFRESH_RESULT_TEXT: Record<RcsScheduledRefresh['result'], string> = {
    applied: 'Fresh cookies applied',
    staged: 'Fresh cookies saved for the next reconnect',
    disabled: 'Skipped: RCS was off',
    unpaired: 'Skipped: the bridge was not paired',
    'missing-cookies': 'Failed: Firefox is not fully signed in to Google',
    unavailable: 'Failed: the bridge could not take the cookies'
};

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** A duration rounded down to whole minutes, hours or days, such as "5 minutes". */
const durationText = (ms: number): string => {
    const minutes = Math.floor(Math.max(0, ms) / 60_000);
    if (minutes < 1) return 'less than a minute';
    if (minutes < 60) return plural(minutes, 'minute');
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? plural(hours, 'hour') : plural(Math.floor(hours / 24), 'day');
};

/** How long ago a Unix-millisecond time was, such as "5 minutes ago". */
const timeAgo = (atMs: number, nowMs: number): string =>
    nowMs - atMs < 60_000 ? 'just now' : `${durationText(nowMs - atMs)} ago`;

/** The phone's own signals: libgm's responding flag and when the phone last sent the bridge anything. */
const phoneText = (status: RunningRcsStatus, nowMs: number): string => {
    const heardMs = status.lastPhoneResponse ? Date.parse(status.lastPhoneResponse) : Number.NaN;
    const lastHeard = Number.isFinite(heardMs) ? `last heard from ${timeAgo(heardMs, nowMs)}` : null;
    if (status.phoneResponding === false) return lastHeard ? `Not responding; ${lastHeard}` : 'Not responding';
    return lastHeard ? `Responding; ${lastHeard}` : 'Not heard from since the bridge connected';
};

const HealthRow = ({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element => (
    <Table.Tr>
        <Table.Th scope="row" w={210}>{label}</Table.Th>
        <Table.Td>{children}</Table.Td>
    </Table.Tr>
);

/**
 * The paired bridge's health in one table: the connection, the phone, the last incoming message,
 * the Firefox cookie the server copies, and the automatic refresh that copies it. Times show as
 * "5 minutes ago", counted from `now`, when this status arrived; the page polls every 3 seconds.
 * Never a cookie, a phone number or message text: the daemon sends only times, an age and words.
 */
const RcsHealthView = ({ status, now }: { status: RunningRcsStatus; now: number }): React.JSX.Element => {
    const lastMessageAt = status.lastMessageReceivedAt ?? null;
    const cookie = status.firefoxCookie ?? null;
    const refresh = status.lastScheduledRefresh ?? null;
    const refreshFailed = refresh?.result === 'missing-cookies' || refresh?.result === 'unavailable';
    return (
        <Table variant="vertical" layout="fixed" withTableBorder aria-label="RCS health">
            <Table.Tbody>
                <HealthRow label="Connection">
                    <Group gap="xs">
                        <Badge
                            role="status"
                            aria-label={`RCS bridge is paired and ${status.connected ? 'connected' : 'disconnected'}`}
                            color={status.connected ? 'green' : 'yellow'}
                            variant="light"
                        >
                            {status.connected ? 'Connected' : 'Disconnected'}
                        </Badge>
                        {status.connected ? null : (
                            <Text span size="sm">The phone may be offline or the cookies expired.</Text>
                        )}
                    </Group>
                </HealthRow>
                <HealthRow label="Phone">{phoneText(status, now)}</HealthRow>
                <HealthRow label="Last message received">
                    {lastMessageAt === null ? 'None since the server started' : timeAgo(lastMessageAt, now)}
                </HealthRow>
                <HealthRow label="Firefox cookie age">
                    {cookie === null
                        ? 'Not checked yet'
                        : cookie.ageMs === null
                            ? `Cookie not found in Firefox (checked ${timeAgo(cookie.checkedAt, now)})`
                            : `${durationText(cookie.ageMs)} (checked ${timeAgo(cookie.checkedAt, now)})`}
                    {cookie?.stale ? (
                        <Text span c="orange"> Stale: Firefox&apos;s Google tab may be stuck.</Text>
                    ) : null}
                </HealthRow>
                <HealthRow label="Automatic cookie refresh">
                    {refresh === null ? 'Not run yet' : (
                        <Text span c={refreshFailed ? 'orange' : undefined}>
                            {`${REFRESH_RESULT_TEXT[refresh.result]}, ${timeAgo(refresh.at, now)}`}
                        </Text>
                    )}
                </HealthRow>
                <HealthRow label="Browser session">{status.browserActive ? 'Active' : 'Not active'}</HealthRow>
                <HealthRow label="Phone ID">{status.phoneID || 'unknown'}</HealthRow>
            </Table.Tbody>
        </Table>
    );
};

export const RcsLayout = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const preferenceMutation = useAppSelector(state => state.configMutations.rcsEnabled);
    const authoritativePreference = useAppSelector(state => state.config.rcsEnabled);
    const [status, setStatus] = useState<RcsStatus | null>(null);
    // When the shown status arrived, so its times read as "5 minutes ago" without a clock in render.
    const [statusReceivedAt, setStatusReceivedAt] = useState(0);
    const [pair, setPair] = useState<RcsPairStatus | null>(null);
    const [cookies, setCookies] = useState('');
    const [busy, setBusy] = useState(false);
    const [confirmUnpair, setConfirmUnpair] = useState(false);
    const [statusLoadState, setStatusLoadState] = useState<StatusLoadState>('loading');
    const [preferenceAttemptActive, setPreferenceAttemptActive] = useState(false);
    const [preferenceError, setPreferenceError] = useState<string | null>(null);
    // The bridge buttons stay disabled while the preference saves, also after leaving and coming back.
    const preferenceSaving = preferenceAttemptActive || preferenceMutation?.status === 'pending';
    const confirmRef = useRef(null);
    const statusRegionRef = useRef<HTMLDivElement | null>(null);
    const latestStatusRef = useRef<RcsStatus | null>(null);
    const preferenceAttemptRef = useRef<boolean | null>(null);
    const preferenceErrorRef = useRef<HTMLParagraphElement | null>(null);
    const statusRequestGenerationRef = useRef(0);
    const statusForegroundOwnerRef = useRef<symbol | null>(null);
    const pairingAttemptInFlightRef = useRef(false);
    const reauthAttemptInFlightRef = useRef(false);
    const unpairDialogOpenRef = useRef(false);
    const unpairFocus = useFocusReturn(statusRegionRef);

    const refresh = async (isForeground = false, focusRegion = false): Promise<void> => {
        if (pairingAttemptInFlightRef.current) return;

        let foregroundOwner: symbol | null = null;
        if (isForeground) {
            if (statusForegroundOwnerRef.current !== null) return;
            foregroundOwner = Symbol('rcs-status-foreground');
            statusForegroundOwnerRef.current = foregroundOwner;
        } else if (statusForegroundOwnerRef.current !== null) {
            return;
        }

        let generation: number;
        let nextStatus: RcsStatus;
        try {
            if (focusRegion) statusRegionRef.current?.focus({ preventScroll: true });
            generation = ++statusRequestGenerationRef.current;
            if (isForeground) setStatusLoadState('loading');

            try {
                nextStatus = await getRcsStatus();
            } catch {
                if (
                    generation !== statusRequestGenerationRef.current ||
                    preferenceAttemptRef.current !== null
                ) return;
                // Initial failures need a recovery path. Background poll failures retain the last-known
                // state without creating a repeated alert every three seconds.
                if (isForeground && latestStatusRef.current === null) setStatusLoadState('failed');
                return;
            }

            if (
                generation !== statusRequestGenerationRef.current ||
                preferenceAttemptRef.current !== null
            ) return;
            latestStatusRef.current = nextStatus;
            setStatus(nextStatus);
            setStatusReceivedAt(Date.now());
            setStatusLoadState('ready');
        } finally {
            if (foregroundOwner !== null && statusForegroundOwnerRef.current === foregroundOwner) {
                statusForegroundOwnerRef.current = null;
            }
        }

        // Pair-state polling is supplementary and must not retain foreground ownership after the
        // primary status has settled. A later status request fences any stale pair result by generation.
        if (nextStatus.available && nextStatus.enabled && nextStatus.running && !nextStatus.connected) {
            try {
                const nextPair = await getRcsPairStatus();
                if (
                    generation === statusRequestGenerationRef.current &&
                    preferenceAttemptRef.current === null
                ) setPair(nextPair);
            } catch {
                // Pair-state polling is supplementary; retain its last-known state on failure.
            }
        } else {
            setPair(null);
        }
    };

    useEffect(() => {
        void refresh(true);
        const t = setInterval(() => void refresh(), POLL_MS);
        return () => {
            clearInterval(t);
            statusRequestGenerationRef.current += 1;
            statusForegroundOwnerRef.current = null;
        };
    }, []);

    useEffect(() => {
        const requestedEnabled = preferenceAttemptRef.current;
        if (requestedEnabled === null || !preferenceAttemptActive) return;
        if (preferenceMutation?.status !== 'confirmed' && preferenceMutation?.status !== 'failed') return;

        // Discard every status request begun before or during this write. A fresh later poll
        // remains authoritative for sidecar running, pairing, and connectivity state.
        statusRequestGenerationRef.current += 1;
        preferenceAttemptRef.current = null;
        setPreferenceAttemptActive(false);

        if (preferenceMutation.status === 'confirmed' && typeof authoritativePreference === 'boolean') {
            const confirmedStatus = latestStatusRef.current
                ? statusAfterPreference(latestStatusRef.current, authoritativePreference)
                : null;
            if (confirmedStatus) {
                latestStatusRef.current = confirmedStatus;
                setStatus(confirmedStatus);
            }
            if (!authoritativePreference) setPair(null);
            if (authoritativePreference === requestedEnabled) {
                showSuccessToast({ id: 'rcs', description: PREFERENCE_SAVED });
            } else {
                setPreferenceError(PREFERENCE_ERROR);
            }
            return;
        }

        setPreferenceError(PREFERENCE_ERROR);
    }, [authoritativePreference, preferenceAttemptActive, preferenceMutation?.status]);

    useEffect(() => {
        if (preferenceError) preferenceErrorRef.current?.focus({ preventScroll: true });
    }, [preferenceError]);

    const saveBridgePreference = (enabled: boolean): void => {
        if (preferenceAttemptRef.current !== null || preferenceSaving || pairingAttemptInFlightRef.current) return;

        statusRegionRef.current?.focus({ preventScroll: true });
        // Invalidate a status result started before the user's choice. Polls remain quiet until
        // this attempt confirms or fails, so they cannot overwrite its last-known rollback point.
        statusRequestGenerationRef.current += 1;
        preferenceAttemptRef.current = enabled;
        setPreferenceAttemptActive(true);
        setPreferenceError(null);
        dispatch(setConfig({ name: 'rcsEnabled', value: enabled }));
    };

    const onStartPairing = async (): Promise<void> => {
        const capturedCookies = cookies.trim();
        if (
            !capturedCookies ||
            pairingAttemptInFlightRef.current ||
            preferenceAttemptRef.current !== null
        ) return;

        pairingAttemptInFlightRef.current = true;
        // Pairing is now the authoritative state transition. Fence any status or pair request
        // admitted before it, and keep later polls out until this action settles.
        statusRequestGenerationRef.current += 1;
        statusRegionRef.current?.focus({ preventScroll: true });
        setBusy(true);
        try {
            const result = await startRcsPairing(capturedCookies);
            setPair(result);
            setCookies('');
            showSuccessToast({ id: 'rcs', description: 'Pairing started — watch for the confirmation emoji.' });
        } catch (ex) {
            showErrorToast({
                id: 'rcs',
                description: safeActionError(
                    ex,
                    'Could not start pairing. Check the cookie capture and try again.'
                )
            });
        } finally {
            pairingAttemptInFlightRef.current = false;
            setBusy(false);
        }
    };

    const onReauth = async (): Promise<void> => {
        const capturedCookies = cookies.trim();
        if (
            !capturedCookies ||
            reauthAttemptInFlightRef.current ||
            unpairDialogOpenRef.current
        ) return;

        reauthAttemptInFlightRef.current = true;
        statusRegionRef.current?.focus({ preventScroll: true });
        setBusy(true);
        try {
            const result = await reauthRcsCookies(capturedCookies);
            const applied = result.reauthed === true;
            const staged = result.reauthed === false && result.staged === true;
            if (!applied && !staged) throw new Error('RCS re-auth result was not confirmed');
            setCookies('');
            showSuccessToast({
                id: 'rcs',
                description: applied
                    ? 'Fresh cookies applied — reconnecting…'
                    : 'Fresh cookies saved — staged for the next reconnect attempt.'
            });
            await refresh();
        } catch (ex) {
            showErrorToast({
                id: 'rcs',
                description: safeActionError(
                    ex,
                    'Could not re-authenticate Google Messages. Capture fresh cookies and try again.'
                )
            });
        } finally {
            reauthAttemptInFlightRef.current = false;
            setBusy(false);
        }
    };

    const onUnpair = async (): Promise<void> => {
        setBusy(true);
        try {
            const result = await unpairRcs();
            setPair(null);
            if (result.localDataCleared && result.resumed) {
                showSuccessToast({
                    id: 'rcs',
                    description: 'Unpaired from Google Messages and cleared the local RCS cache.'
                });
            } else if (!result.localDataCleared) {
                const failedParts = [
                    result.databaseCleared ? null : 'cached messages and sync history',
                    result.mediaCleared ? null : 'decrypted media'
                ].filter(Boolean);
                showErrorToast({
                    id: 'rcs',
                    description:
                        `Google Messages was unpaired, but this server could not fully clear ${failedParts.join(' and ')}. ` +
                        (result.resumed
                            ? 'Retry Unpair after checking the server logs.'
                            : 'Local RCS sync also did not resume; restart the server after checking its logs.')
                });
            } else {
                showErrorToast({
                    id: 'rcs',
                    description:
                        'Google Messages was unpaired and the local RCS cache was cleared, but local RCS sync did not resume. ' +
                        'Restart the server after checking its logs.'
                });
            }
            await refresh();
        } finally {
            setBusy(false);
        }
    };

    const openUnpairConfirmation = (): void => {
        if (reauthAttemptInFlightRef.current || unpairDialogOpenRef.current) return;
        unpairDialogOpenRef.current = true;
        unpairFocus.captureFocus();
        setConfirmUnpair(true);
    };

    const finishUnpairExit = (): void => {
        unpairFocus.restoreFocus();
        // restoreFocus schedules its focus transfer for the next timer turn. Queue release after
        // it so a newly admitted re-auth action cannot have its focus stolen by the exiting modal.
        setTimeout(() => {
            unpairDialogOpenRef.current = false;
        }, 0);
    };

    const header = (
        <Stack gap={4}>
            <Flex direction="row" align="center" gap={10}>
                <FaGoogle size={22} />
                <PageTitle>Google Messages (RCS)</PageTitle>
            </Flex>
            <Text size="sm" c="dimmed">
                The RCS bridge (gator-rcs) is free software under the AGPL-3.0-or-later license. Its source is
                in the Gator repository under packages/rcs-sidecar, at this build's commit.
            </Text>
        </Stack>
    );

    const isPairing = Boolean(
        status?.available
        && status.enabled
        && status.running
        && (pair?.state === 'awaiting_emoji' || pair?.state === 'pairing')
    );
    const isStatusRegionBusy = statusLoadState === 'loading'
        || busy
        || preferenceSaving
        || Boolean(status?.available && status.enabled && !status.running && status.state === 'starting')
        || isPairing;

    let body: React.JSX.Element;
    if (!status && statusLoadState === 'failed') {
        body = (
            <Stack>
                <Alert
                    color="red"
                    variant="light"
                    icon={<AiOutlineWarning />}
                    title="RCS status unavailable"
                    role="alert"
                    aria-label="RCS status unavailable"
                >
                    The RCS bridge status could not be loaded. Check that the server is still running, then try again.
                </Alert>
                <Box>
                    <Button type="button" color="gator" onClick={() => void refresh(true, true)}>Retry status check</Button>
                </Box>
            </Stack>
        );
    } else if (!status) {
        body = (
            <Group role="status" aria-label="Loading RCS bridge status">
                <Loader size="sm" />
                <Text>Loading RCS bridge status…</Text>
            </Group>
        );
    } else if (!status.available) {
        // ----- Unsupported installation -----
        body = (
            <Alert
                color="yellow"
                variant="light"
                icon={<AiOutlineWarning />}
                title="RCS is unavailable on this build"
                role="alert"
                aria-label="RCS is unavailable on this build"
            >
                This server build does not include a compatible RCS sidecar for this Mac. Install a build that
                supports this Mac&apos;s architecture to set up RCS. iMessage continues to work normally.
            </Alert>
        );
    } else if (!status.enabled) {
        // ----- Disabled -----
        body = (
            <Stack>
                <Alert color="gray" variant="light" icon={<AiOutlineInfoCircle />}>
                    The RCS bridge is <b>off</b>. Enabling it spawns the <Code>gator-rcs</Code> sidecar, which pairs
                    with Google Messages on your phone as a companion device to carry RCS (and Google-Messages-held
                    SMS/MMS). It runs entirely on this Mac.
                </Alert>
                <Box>
                    <Button
                        type="button"
                        color="gator"
                        loading={preferenceSaving}
                        disabled={preferenceSaving}
                        onClick={() => saveBridgePreference(true)}
                    >
                        Enable RCS bridge
                    </Button>
                </Box>
            </Stack>
        );
    } else if (!status.running && status.state === 'failed') {
        // ----- Enabled, repeated launch failures -----
        body = (
            <Stack>
                <Alert
                    color="red"
                    variant="light"
                    icon={<AiOutlineWarning />}
                    title="RCS bridge failed to start"
                    role="alert"
                    aria-label="RCS bridge failed to start"
                >
                    {status.error} Check the local server logs, then disable and re-enable RCS to try again.
                </Alert>
                <Box>
                    <Button
                        type="button"
                        variant="default"
                        loading={preferenceSaving}
                        disabled={preferenceSaving}
                        onClick={() => saveBridgePreference(false)}
                    >
                        Disable RCS bridge
                    </Button>
                </Box>
            </Stack>
        );
    } else if (!status.running) {
        // ----- Enabled, sidecar starting -----
        body = (
            <Stack>
                <Group role="status" aria-label="Starting RCS sidecar">
                    <Loader size="sm" />
                    <Text>Starting the RCS sidecar… this can take a moment on first launch.</Text>
                </Group>
                <Box>
                    <Button
                        type="button"
                        variant="default"
                        loading={preferenceSaving}
                        disabled={preferenceSaving}
                        onClick={() => saveBridgePreference(false)}
                    >
                        Disable RCS bridge
                    </Button>
                </Box>
            </Stack>
        );
    } else if (status.paired && pair?.state !== 'awaiting_emoji' && pair?.state !== 'pairing') {
        // ----- Paired (and NOT mid-handshake) -----
        // `paired` can flip true a beat BEFORE the emoji is confirmed, so an in-flight
        // `awaiting_emoji`/`pairing` state wins over this branch — otherwise the user sees the
        // paired/"session stale" view (blank Phone ID) instead of the "tap this emoji" screen.
        body = (
            <Stack>
                <RcsHealthView status={status} now={statusReceivedAt} />
                {!status.connected ? (
                    // ----- Paired but disconnected → session expired: re-authenticate WITHOUT re-pairing -----
                    // Distinct from the unpaired pairing flow: no emoji tap, just fresh cookies applied to
                    // the live session (libgm v0.6.0+). Triggered by paired:true + connected:false.
                    <>
                        <Divider />
                        <Alert color="orange" variant="light" icon={<AiOutlineWarning />} title="Session expired — re-authenticate">
                            The bridge is paired but its Google session went stale (expired cookies, or a
                            <Code>GAIA_LOGGED_OUT</Code> alert). Paste <b>fresh</b> cookies to reconnect — you do
                            <b> not</b> need to re-pair (no emoji tap).
                        </Alert>
                        <CookieInstructions />
                        <Textarea
                            label="Paste the copied cURL command or raw cookie header"
                            placeholder="curl 'https://messages.google.com/...' -H 'cookie: SID=...; HSID=...' ..."
                            minRows={6}
                            autosize
                            disabled={busy}
                            value={cookies}
                            onChange={e => setCookies(e.currentTarget.value)}
                        />
                        <Box>
                            <Button
                                type="button"
                                color="gator"
                                loading={busy}
                                disabled={!cookies.trim() || busy}
                                onClick={() => void onReauth()}
                            >
                                Re-authenticate
                            </Button>
                        </Box>
                    </>
                ) : null}
                <Divider />
                <Box>
                    <Button
                        type="button"
                        color="red"
                        leftSection={<FiTrash aria-hidden="true" focusable="false" />}
                        loading={busy}
                        onClick={openUnpairConfirmation}
                    >
                        Unpair
                    </Button>
                    <Text fz="xs" c="dimmed" mt={6}>
                        Unpairing deletes the saved Google Messages session and clears this server&apos;s cached RCS
                        conversations, messages, attachment keys, reactions, sync history, and decrypted media. Other
                        server settings and data stay in place. You&apos;ll need fresh cookies to re-pair.
                    </Text>
                </Box>
            </Stack>
        );
    } else if (pair && pair.state === 'awaiting_emoji') {
        // ----- Awaiting the emoji tap -----
        body = (
            <Stack
                align="center"
                gap="md"
                role="status"
                aria-label="Waiting for RCS pairing confirmation"
            >
                <Text fz="lg" fw={600}>Tap this emoji on your phone</Text>
                <Text style={{ fontSize: 96, lineHeight: 1 }}>{pair.emoji ?? '❓'}</Text>
                <Text c="dimmed" ta="center">
                    Your phone is showing a set of emoji. Tap the one above to confirm the pairing.
                </Text>
                <Loader size="sm" />
            </Stack>
        );
    } else if (pair && pair.state === 'pairing') {
        // ----- Handshake in progress (cookies submitted, Google issuing the emoji) -----
        // NOTE: `awaiting_cookies` deliberately falls through to the cookie-capture form below —
        // it is the *pre-submission* state, so showing a spinner there is a dead-end (no input).
        body = (
            <Group role="status" aria-label="RCS pairing in progress">
                <Loader size="sm" />
                <Text>Pairing in progress… waiting for Google to issue the confirmation emoji.</Text>
            </Group>
        );
    } else if (pair && pair.state === 'failed') {
        // ----- Failed -----
        body = (
            <Stack>
                <Alert color="red" variant="light" icon={<AiOutlineWarning />} title="Pairing failed">
                    {pair.error ?? 'The pairing attempt failed. Capture fresh cookies and try again.'}
                </Alert>
                <CookieInstructions />
                <Textarea
                    label="Paste the copied cURL command or raw cookie header"
                    placeholder="curl 'https://messages.google.com/...' -H 'cookie: SID=...; HSID=...' ..."
                    minRows={6}
                    autosize
                    disabled={busy || preferenceSaving}
                    value={cookies}
                    onChange={e => setCookies(e.currentTarget.value)}
                />
                <Box>
                    <Button
                        type="button"
                        color="gator"
                        loading={busy}
                        disabled={!cookies.trim() || busy || preferenceSaving}
                        onClick={() => void onStartPairing()}
                    >
                        Retry pairing
                    </Button>
                </Box>
            </Stack>
        );
    } else {
        // ----- Unpaired: the cookie-capture form -----
        body = (
            <Stack>
                <CookieInstructions />
                <Textarea
                    label="Paste the copied cURL command or raw cookie header"
                    placeholder="curl 'https://messages.google.com/...' -H 'cookie: SID=...; HSID=...' ..."
                    minRows={6}
                    autosize
                    disabled={busy || preferenceSaving}
                    value={cookies}
                    onChange={e => setCookies(e.currentTarget.value)}
                />
                <Group>
                    <Button
                        type="button"
                        color="gator"
                        loading={busy}
                        disabled={!cookies.trim() || busy || preferenceSaving}
                        onClick={() => void onStartPairing()}
                    >
                        Start pairing
                    </Button>
                    <Button
                        type="button"
                        variant="default"
                        loading={preferenceSaving}
                        disabled={preferenceSaving || busy}
                        onClick={() => saveBridgePreference(false)}
                    >
                        Disable RCS bridge
                    </Button>
                </Group>
            </Stack>
        );
    }

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                {header}
                <Divider orientation="horizontal" />
                <Box
                    ref={statusRegionRef}
                    role="region"
                    aria-label="RCS bridge status"
                    aria-busy={isStatusRegionBusy}
                    aria-describedby={preferenceError ? 'rcs-preference-error' : undefined}
                    tabIndex={-1}
                >
                    {preferenceError ? (
                        <Text
                            id="rcs-preference-error"
                            ref={preferenceErrorRef}
                            role="alert"
                            tabIndex={-1}
                            c="red"
                            mb="md"
                        >
                            {preferenceError}
                        </Text>
                    ) : null}
                    {body}
                </Box>
            </Stack>

            <ConfirmationDialog
                modalRef={confirmRef}
                onClose={() => {
                    setConfirmUnpair(false);
                }}
                body={
                    'Are you sure you want to unpair from Google Messages?<br /><br />' +
                    'This deletes the saved Google Messages session and clears locally cached RCS conversations, ' +
                    'messages, attachment keys, reactions, sync history, and decrypted media. It does not erase other ' +
                    'server settings or data. You will need fresh cookies to re-pair.'
                }
                acceptError={UNPAIR_ERROR}
                onAccept={onUnpair}
                onExitTransitionEnd={finishUnpairExit}
                isOpen={confirmUnpair}
            />
        </Box>
    );
};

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
} from '@mantine/core';
import { FaGoogle } from 'react-icons/fa';
import { AiOutlineInfoCircle, AiOutlineWarning } from 'react-icons/ai';
import { FiTrash } from 'react-icons/fi';

import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { showErrorToast, showSuccessToast } from '../../utils/ToastUtils';
import { useAppDispatch } from '../../hooks';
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

const errMsg = (ex: unknown): string => (ex instanceof Error ? ex.message : String(ex));

/** The Firefox / cURL cookie-capture walkthrough (the documented mautrix Gaia-pairing flow). */
const CookieInstructions = (): JSX.Element => (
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
                Open <b>DevTools → Network</b> (F12), then right-click any request to{' '}
                <Code>messages.google.com</Code> → <b>Copy → Copy as cURL</b>.
            </List.Item>
            <List.Item>Paste it below and click <b>Start pairing</b>.</List.Item>
            <List.Item>
                After the emoji appears and you tap it on the phone, <b>close the Firefox window WITHOUT logging out</b>{' '}
                (logging out invalidates the cookies).
            </List.Item>
        </List>
        <Alert color="yellow" variant="light" icon={<AiOutlineWarning />}>
            The pasted value contains live Google session credentials. It is sent only to this server on{' '}
            <Code>localhost</Code> and is never logged or stored in plaintext.
        </Alert>
    </Stack>
);

export const RcsLayout = (): JSX.Element => {
    const dispatch = useAppDispatch();
    const [status, setStatus] = useState<RcsStatus | null>(null);
    const [pair, setPair] = useState<RcsPairStatus | null>(null);
    const [cookies, setCookies] = useState('');
    const [busy, setBusy] = useState(false);
    const [confirmUnpair, setConfirmUnpair] = useState(false);
    const confirmRef = useRef(null);

    const refresh = async (): Promise<void> => {
        try {
            const s = await getRcsStatus();
            setStatus(s);
            // Poll the pairing state machine whenever the bridge is up but not fully CONNECTED —
            // covers the unpaired flow (cookie form / emoji) AND the brief window where `paired`
            // flips true mid-handshake while still `awaiting_emoji`. Gating on `!paired` (the old
            // behaviour) nulled `pair` the instant paired flipped, so the emoji screen never showed
            // and the dashboard fell through to the "session stale" panel — confusing mid-pairing.
            if (s.enabled && s.running && !s.connected) {
                setPair(await getRcsPairStatus());
            } else {
                setPair(null);
            }
        } catch (ex) {
            // A transient poll failure shouldn't wipe the last-known state; just skip this tick.
        }
    };

    useEffect(() => {
        void refresh();
        const t = setInterval(() => void refresh(), POLL_MS);
        return () => clearInterval(t);
    }, []);

    const enableBridge = (): void => {
        dispatch(setConfig({ name: 'rcs_enabled', value: true }));
        showSuccessToast({ id: 'rcs', description: 'Enabling the RCS bridge — the sidecar will start shortly.' });
    };

    const disableBridge = (): void => {
        dispatch(setConfig({ name: 'rcs_enabled', value: false }));
        showSuccessToast({ id: 'rcs', description: 'RCS bridge disabled.' });
    };

    const onStartPairing = async (): Promise<void> => {
        if (!cookies.trim()) return;
        setBusy(true);
        try {
            const result = await startRcsPairing(cookies.trim());
            setPair(result);
            setCookies('');
            showSuccessToast({ id: 'rcs', description: 'Pairing started — watch for the confirmation emoji.' });
        } catch (ex) {
            showErrorToast({ id: 'rcs', description: `Failed to start pairing: ${errMsg(ex)}` });
        } finally {
            setBusy(false);
        }
    };

    const onReauth = async (): Promise<void> => {
        if (!cookies.trim()) return;
        setBusy(true);
        try {
            await reauthRcsCookies(cookies.trim());
            setCookies('');
            // The sidecar reconnects asynchronously — the 3s status poll flips to Connected.
            showSuccessToast({ id: 'rcs', description: 'Fresh cookies applied — reconnecting…' });
            await refresh();
        } catch (ex) {
            showErrorToast({ id: 'rcs', description: `Re-authentication failed: ${errMsg(ex)}` });
        } finally {
            setBusy(false);
        }
    };

    const onUnpair = async (): Promise<void> => {
        setBusy(true);
        try {
            await unpairRcs();
            setPair(null);
            showSuccessToast({ id: 'rcs', description: 'Unpaired from Google Messages.' });
            await refresh();
        } catch (ex) {
            showErrorToast({ id: 'rcs', description: `Failed to unpair: ${errMsg(ex)}` });
        } finally {
            setBusy(false);
        }
    };

    const header = (
        <Flex direction="row" align="center" gap={10}>
            <FaGoogle size={22} />
            <Text fz="2xl">Google Messages (RCS)</Text>
        </Flex>
    );

    let body: JSX.Element;
    if (!status) {
        body = (
            <Group>
                <Loader size="sm" />
                <Text>Loading RCS bridge status…</Text>
            </Group>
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
                    <Button color="gator" onClick={enableBridge}>Enable RCS bridge</Button>
                </Box>
            </Stack>
        );
    } else if (!status.running) {
        // ----- Enabled, sidecar starting -----
        body = (
            <Stack>
                <Group>
                    <Loader size="sm" />
                    <Text>Starting the RCS sidecar… this can take a moment on first launch.</Text>
                </Group>
                <Box>
                    <Button variant="default" onClick={disableBridge}>Disable RCS bridge</Button>
                </Box>
            </Stack>
        );
    } else if (status.paired && pair?.state !== 'awaiting_emoji' && pair?.state !== 'pairing') {
        // ----- Paired (and NOT mid-handshake) -----
        // `paired` can flip true a beat BEFORE the emoji is confirmed, so an in-flight
        // `awaiting_emoji`/`pairing` state wins over this branch — otherwise the user sees the
        // paired/"session stale" view (blank Phone ID) instead of the "tap this emoji" screen.
        const liveness = status.connected ? 'Connected' : 'Disconnected (phone may be offline or cookies expired)';
        body = (
            <Stack>
                <Group>
                    <Badge color="green" size="lg">Paired</Badge>
                    <Badge color={status.connected ? 'green' : 'yellow'} size="lg" variant="light">{liveness}</Badge>
                </Group>
                <Box>
                    <Text><b>Phone ID:</b> {status.phoneID ?? 'unknown'}</Text>
                    {status.phoneResponding !== undefined ? (
                        <Text><b>Phone responding:</b> {status.phoneResponding ? 'yes' : 'no'}</Text>
                    ) : null}
                    {status.browserActive !== undefined ? (
                        <Text><b>Browser session active:</b> {status.browserActive ? 'yes' : 'no'}</Text>
                    ) : null}
                </Box>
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
                            value={cookies}
                            onChange={e => setCookies(e.currentTarget.value)}
                        />
                        <Box>
                            <Button color="gator" loading={busy} disabled={!cookies.trim()} onClick={() => void onReauth()}>
                                Re-authenticate
                            </Button>
                        </Box>
                    </>
                ) : null}
                <Divider />
                <Box>
                    <Button color="red" leftSection={<FiTrash />} loading={busy} onClick={() => setConfirmUnpair(true)}>
                        Unpair
                    </Button>
                    <Text fz="xs" c="dimmed" mt={6}>
                        Unpairing disconnects the bridge and deletes the saved session. You&apos;ll need to re-pair with
                        fresh cookies to reconnect.
                    </Text>
                </Box>
            </Stack>
        );
    } else if (pair && pair.state === 'awaiting_emoji') {
        // ----- Awaiting the emoji tap -----
        body = (
            <Stack align="center" gap="md">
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
            <Group>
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
                    value={cookies}
                    onChange={e => setCookies(e.currentTarget.value)}
                />
                <Box>
                    <Button color="gator" loading={busy} disabled={!cookies.trim()} onClick={() => void onStartPairing()}>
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
                    value={cookies}
                    onChange={e => setCookies(e.currentTarget.value)}
                />
                <Group>
                    <Button color="gator" loading={busy} disabled={!cookies.trim()} onClick={() => void onStartPairing()}>
                        Start pairing
                    </Button>
                    <Button variant="default" onClick={disableBridge}>Disable RCS bridge</Button>
                </Group>
            </Stack>
        );
    }

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                {header}
                <Divider orientation="horizontal" />
                {body}
            </Stack>

            <ConfirmationDialog
                modalRef={confirmRef}
                onClose={() => setConfirmUnpair(false)}
                body={
                    'Are you sure you want to unpair from Google Messages?<br /><br />' +
                    'This disconnects the bridge and deletes the saved session. You will need to re-pair with fresh ' +
                    'cookies to reconnect.'
                }
                onAccept={() => void onUnpair()}
                isOpen={confirmUnpair}
            />
        </Box>
    );
};

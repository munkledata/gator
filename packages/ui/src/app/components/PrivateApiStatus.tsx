import React, { useEffect, useState } from 'react';
import {
    Box,
    Text,
    Group,
    List,
    Tooltip
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { keyframes } from '@emotion/react';
import { BiRefresh } from 'react-icons/bi';
import { getPrivateApiStatus } from '../utils/IpcUtils';

const spin = keyframes`
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
`;

// How often to re-check the helper connection while this widget is on screen.
// The helper dylib takes a few seconds to connect + authenticate after the
// server boots, so a single check on mount often reports "No" before the helper
// has finished connecting. Polling keeps the status accurate on its own — the
// user no longer has to click refresh to see it flip to "Yes".
const POLL_INTERVAL_MS = 5000;


export const PrivateApiStatus = (): JSX.Element => {
    const [showProgress, setShowProgress] = useDisclosure();
    const [status, setStatus] = useState((): NodeJS.Dict<any> | null => {
        return null;
    });

    // `manual` drives the spinner: only the user's click (and the very first
    // load) spins the icon; the background polls every few seconds update the
    // status silently so it isn't constantly spinning.
    const refreshStatus = (manual = true) => {
        if (manual) setShowProgress.open();
        getPrivateApiStatus()
            .then(status => {
                if (status) setStatus(status);
            })
            .catch(() => {
                // A transient IPC hiccup — keep the last known status and let
                // the next poll try again.
            })
            .finally(() => {
                if (!manual) return;
                // I like longer spinning
                setTimeout(() => {
                    setShowProgress.close();
                }, 1000);
            });
    };

    useEffect(() => {
        refreshStatus();
        const intervalId = setInterval(() => refreshStatus(false), POLL_INTERVAL_MS);
        return () => clearInterval(intervalId);
    }, []);

    // Until the first check comes back (status is still null), show a neutral
    // "…" instead of a scary "No" — the widget isn't reporting a failure yet,
    // it just hasn't checked. After that, report the real Yes/No.
    const connected = status == null ? '...' : (status.connected ?? false) ? 'Yes' : 'No';
    const ftConnected = status == null ? '...' : (status.ft_connected ?? false) ? 'Yes' : 'No';
    return (
        <Box p={12} w='325px' style={{ border: '1px solid var(--mantine-color-dark-4)', borderRadius: 'var(--mantine-radius-lg)' }}>
            <Group align='center'>
                <Text fz='lg' fw='bold'>Private API Status</Text>
                <Tooltip label='Refresh status' withArrow aria-label='refresh private api status'>
                    <Box
                        style={{ cursor: 'pointer', animation: showProgress ? `${spin} infinite 1s linear` : undefined }}
                        onClick={() => refreshStatus()}
                    >
                        <BiRefresh />
                    </Box>
                </Tooltip>
            </Group>
            <List mt={8} ml={32}>
                <List.Item>
                    <Text fz='md'><strong>Messages</strong>:&nbsp;
                        <Box>{connected}</Box>
                    </Text>
                </List.Item>
                <List.Item>
                    <Text fz='md'><strong>FaceTime</strong>:&nbsp;
                        <Box>{ftConnected}</Box>
                    </Text>
                </List.Item>
            </List>
        </Box>
    );
};

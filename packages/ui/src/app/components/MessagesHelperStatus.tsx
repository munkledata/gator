import React, { useId, useRef } from 'react';
import { Badge, Button, Group, Stack, Text } from '@mantine/core';

import { adminContractClient } from 'lib/adminContractClient';
import { useBoundedRead } from '../hooks/UseBoundedRead';
import { SectionTitle } from './PageHeading';

type HelperState = NonNullable<
    Awaited<ReturnType<typeof adminContractClient.getPrivateApiStatus>>['messages_helper']
>['state'];

const PRESENTATION: Record<HelperState, { label: string; color: string; explanation: string }> = {
    authenticated: {
        label: 'Connected',
        color: 'green',
        explanation: 'The Messages helper is running and has authenticated with Gator.'
    },
    waiting_for_authentication: {
        label: 'Waiting for connection',
        color: 'yellow',
        explanation: 'Gator is waiting for the Messages helper to connect and authenticate.'
    },
    not_listening: {
        label: 'Not listening',
        color: 'yellow',
        explanation: 'Gator is not accepting a helper connection. The helper is not connected.'
    },
    unavailable: {
        label: 'Unavailable',
        color: 'gray',
        explanation: 'This server has no verified Messages helper available.'
    }
};

export const MessagesHelperStatus = (): React.JSX.Element => {
    const [status, refreshStatus] = useBoundedRead(adminContractClient.getPrivateApiStatus, true, { autoRefresh: true });
    const headingId = useId();
    const regionRef = useRef<HTMLDivElement>(null);
    const helper = status?.messages_helper;
    const presentation = helper ? PRESENTATION[helper.state] : undefined;
    const loading = status === undefined;

    const refresh = (): void => {
        regionRef.current?.focus({ preventScroll: true });
        refreshStatus();
    };

    return (
        <Stack ref={regionRef} role='region' aria-labelledby={headingId} aria-busy={loading} tabIndex={-1}>
            <Group justify='space-between'>
                <SectionTitle id={headingId}>Messages Helper</SectionTitle>
                <Button type='button' size='xs' variant='light' onClick={refresh} disabled={loading}>
                    Refresh Messages helper status
                </Button>
            </Group>
            <Stack gap='xs' role={status === null ? 'alert' : 'status'}>
                <Badge color={presentation?.color ?? 'gray'} variant='light'>
                    {loading ? 'Checking…' : presentation?.label ?? 'Unknown'}
                </Badge>
                <Text size='sm'>
                    {loading
                        ? 'Checking the current Messages helper connection…'
                        : status === null
                            ? 'Could not check the Messages helper. Check that Gator is running, then refresh the status.'
                            : presentation?.explanation ?? 'This server does not report the current Messages helper status.'}
                </Text>
            </Stack>
            <Text size='sm' c='dimmed'>
                The legacy Private API switches do not control this helper. Status refreshes automatically while this page is visible.
            </Text>
        </Stack>
    );
};

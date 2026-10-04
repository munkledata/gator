import React from 'react';
import { Alert, Badge, Button, Group, Loader, Stack, Table, Text } from '@mantine/core';

import { adminContractClient } from 'lib/adminContractClient';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { SectionTitle } from './PageHeading';
import { TableScrollRegion } from './TableScrollRegion';
import { useBoundedRead } from '../hooks/UseBoundedRead';

const SERVICE_HEALTH_FAILURE_MESSAGE =
    'Could not load service status. Check that the server is still running, then try again.';

type AdminHealthResult = Awaited<ReturnType<typeof adminContractClient.getAdminHealth>>;
type AdminHealthState = AdminHealthResult['state'];
type AdminServiceHealth = AdminHealthResult['services'][string];
const STATE_LABELS: Record<AdminHealthState, string> = {
    healthy: 'Healthy',
    degraded: 'Degraded',
    unhealthy: 'Unhealthy'
};

const STATE_COLORS: Record<AdminHealthState, string> = {
    healthy: 'green',
    degraded: 'yellow',
    unhealthy: 'red'
};

const compareServiceNames = (
    [left]: [string, AdminServiceHealth],
    [right]: [string, AdminServiceHealth]
): number => left < right ? -1 : left > right ? 1 : 0;

const servicePresentation = (status: AdminServiceHealth): {
    color: string;
    requirement: string;
    status: string;
} => {
    if (!('classification' in status)) {
        return { color: 'gray', requirement: 'Unclassified', status: 'Unclassified' };
    }
    const classification = status.classification;
    return {
        color: STATE_COLORS[classification.state],
        requirement: classification.requirement === 'required' ? 'Required' : 'Optional',
        status: STATE_LABELS[classification.state]
    };
};

export const ServiceHealthPanel = (): React.JSX.Element => {
    const bridgeAvailable = isAdminRouteBridgeAvailable();
    const [health, refreshHealth] = useBoundedRead(adminContractClient.getAdminHealth, bridgeAvailable, { autoRefresh: true });

    const services = health ? Object.entries(health.services).sort(compareServiceNames) : [];

    return (
        <Stack
            px={20}
            pb={20}
            pt={8}
            role='region'
            aria-labelledby='service-health-title'
            aria-busy={bridgeAvailable && health === undefined}
        >
            <SectionTitle id='service-health-title'>Service Status</SectionTitle>
            {!bridgeAvailable ? (
                <Alert color='gray' variant='light' title='Desktop app only' role='status'>
                    Detailed service status is available only in the Gator desktop app.
                </Alert>
            ) : null}
            {bridgeAvailable && health === undefined ? (
                <Group role='status' aria-label='Loading service status'>
                    <Loader size='sm' />
                    <Text>Loading service status…</Text>
                </Group>
            ) : null}
            {bridgeAvailable && health === null ? (
                <Alert color='red' variant='light' title='Service status unavailable' role='alert'>
                    <Text size='sm'>{SERVICE_HEALTH_FAILURE_MESSAGE}</Text>
                    <Button type='button' size='xs' mt='sm' variant='light' onClick={refreshHealth}>
                        Retry service status
                    </Button>
                </Alert>
            ) : null}
            {bridgeAvailable && health ? (
                <>
                    <Group gap='xs' aria-label='Service health summary'>
                        <Badge color={STATE_COLORS[health.state]} variant='light'>
                            Overall: {STATE_LABELS[health.state]}
                        </Badge>
                        <Badge color={health.ready ? 'green' : 'red'} variant='light'>
                            Readiness: {health.ready ? 'Ready' : 'Not ready'}
                        </Badge>
                        <Button type='button' size='xs' variant='subtle' onClick={refreshHealth}>
                            Refresh status
                        </Button>
                    </Group>
                    <TableScrollRegion label='Service status table'>
                        <Table striped highlightOnHover withTableBorder miw={520}>
                            <Table.Thead>
                                <Table.Tr>
                                    <Table.Th>Service</Table.Th>
                                    <Table.Th>Status</Table.Th>
                                    <Table.Th>Requirement</Table.Th>
                                </Table.Tr>
                            </Table.Thead>
                            <Table.Tbody>
                                {services.length === 0 ? (
                                    <Table.Tr>
                                        <Table.Td colSpan={3}>No service reporters are available.</Table.Td>
                                    </Table.Tr>
                                ) : services.map(([name, status]) => {
                                    const presentation = servicePresentation(status);
                                    return (
                                        <Table.Tr key={name}>
                                            <Table.Td>{name}</Table.Td>
                                            <Table.Td>
                                                <Badge color={presentation.color} variant='light'>
                                                    {presentation.status}
                                                </Badge>
                                            </Table.Td>
                                            <Table.Td>{presentation.requirement}</Table.Td>
                                        </Table.Tr>
                                    );
                                })}
                            </Table.Tbody>
                        </Table>
                    </TableScrollRegion>
                </>
            ) : null}
        </Stack>
    );
};

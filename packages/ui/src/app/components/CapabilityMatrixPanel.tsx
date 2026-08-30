import React from 'react';
import { Alert, Badge, Box, Button, Group, Stack, Table, Text } from '@mantine/core';
import type {
    AdminCapabilityLiveValidation,
    AdminCapabilityStatus,
    AdminCapabilityUnavailableReason
} from '@bluebubbles/admin-contract/capabilities';
import { useCapabilityMatrix } from '../capabilities';
import { SectionTitle } from './PageHeading';
import { TableScrollRegion } from './TableScrollRegion';

const STATUS_LABELS: Record<AdminCapabilityStatus, string> = {
    implemented: 'Implemented',
    experimental: 'Experimental',
    live_verified: 'Live verified',
    unsupported: 'Unsupported',
    deferred: 'Deferred'
};

const STATUS_COLORS: Record<AdminCapabilityStatus, string> = {
    implemented: 'blue',
    experimental: 'yellow',
    live_verified: 'green',
    unsupported: 'gray',
    deferred: 'violet'
};

const LIVE_VALIDATION_LABELS: Record<AdminCapabilityLiveValidation, string> = {
    pending: 'Live validation pending',
    verified: 'Live verified',
    not_applicable: 'Not applicable'
};

const UNAVAILABLE_REASON_LABELS: Record<AdminCapabilityUnavailableReason, string> = {
    unsupported_platform: 'Unsupported platform',
    unsupported_architecture: 'Unsupported architecture',
    deployment_mode: 'Unavailable in this deployment mode',
    local_admin_required: 'Local desktop admin required',
    runtime_dependency: 'Required runtime component unavailable',
    unsupported: 'Unsupported',
    deferred: 'Deferred'
};

const displayValues = (values: readonly string[]): string =>
    values.length === 0 ? 'None' : values.map(value => value.replaceAll('_', ' ')).join(', ');

export const CapabilityMatrixPanel = (): React.JSX.Element => {
    const { status, matrix, loadedAt, retry } = useCapabilityMatrix();

    return (
        <Stack px={20} pb={20} pt={8} role='region' aria-labelledby='capability-matrix-title'>
            <SectionTitle id='capability-matrix-title'>Capability Matrix</SectionTitle>
            <Text size='sm' c='dimmed'>
                Maturity describes the product implementation. Each availability snapshot is calculated by this
                daemon from build, process, listener, and native-component facts at refresh time.
            </Text>
            <Text size='xs' c='dimmed'>
                Subsystems with a richer live status remain authoritative for their own controls; this matrix
                supplies shared scope and availability metadata instead of replacing those status checks.
            </Text>
            {status === 'loading' ? (
                <Text role='status'>Loading capability matrix…</Text>
            ) : null}
            {status === 'error' ? (
                <Alert color='red' title='Capability matrix unavailable' role='alert'>
                    <Text size='sm'>Feature controls remain unavailable until the server returns a valid matrix.</Text>
                    <Button type='button' size='xs' mt='sm' variant='light' onClick={retry}>
                        Retry capability check
                    </Button>
                </Alert>
            ) : null}
            {matrix ? (
                <>
                    <Group gap='xs' aria-label='Runtime capability snapshot facts'>
                        <Badge variant='light'>Platform: {matrix.runtime.platform}</Badge>
                        <Badge variant='light'>Architecture: {matrix.runtime.architecture}</Badge>
                        <Badge variant='light'>Mode: {matrix.runtime.deploymentMode.replaceAll('_', ' ')}</Badge>
                        <Badge variant='light'>Primary listener: {matrix.runtime.primaryListener.replaceAll('_', ' ')}</Badge>
                        <Badge variant='light' color={matrix.runtime.localAdminAvailable ? 'green' : 'gray'}>
                            Local admin: {matrix.runtime.localAdminAvailable ? 'available' : 'unavailable'}
                        </Badge>
                        {loadedAt === null ? null : (
                            <Badge variant='light'>Snapshot: {new Date(loadedAt).toLocaleTimeString()}</Badge>
                        )}
                        <Button
                            type='button'
                            size='xs'
                            variant='subtle'
                            loading={status === 'loading'}
                            onClick={retry}
                        >
                            Refresh matrix
                        </Button>
                    </Group>
                    <TableScrollRegion label='Capability matrix table'>
                        <Table striped highlightOnHover withTableBorder miw={980}>
                            <Table.Thead>
                                <Table.Tr>
                                    <Table.Th>Capability</Table.Th>
                                    <Table.Th>Maturity</Table.Th>
                                    <Table.Th>Snapshot availability</Table.Th>
                                    <Table.Th>Transport</Table.Th>
                                    <Table.Th>Listener scope</Table.Th>
                                    <Table.Th>Architecture / mode</Table.Th>
                                    <Table.Th>Live validation</Table.Th>
                                </Table.Tr>
                            </Table.Thead>
                            <Table.Tbody>
                                {matrix.capabilities.map(capability => (
                                    <Table.Tr key={capability.id}>
                                        <Table.Td>
                                            <Text fw={600} size='sm'>{capability.label}</Text>
                                            <Text size='xs' c='dimmed'>{capability.id}</Text>
                                            <Text size='xs'>{capability.description}</Text>
                                        </Table.Td>
                                        <Table.Td>
                                            <Badge color={STATUS_COLORS[capability.status]} variant='light'>
                                                {STATUS_LABELS[capability.status]}
                                            </Badge>
                                        </Table.Td>
                                        <Table.Td>
                                            <Badge
                                                color={capability.availability === 'available' ? 'green' : 'gray'}
                                                variant='light'
                                            >
                                                {capability.availability === 'available'
                                                    ? 'Available'
                                                    : capability.unavailableReason
                                                        ? UNAVAILABLE_REASON_LABELS[capability.unavailableReason]
                                                        : 'Unavailable'}
                                            </Badge>
                                        </Table.Td>
                                        <Table.Td>{displayValues(capability.transports)}</Table.Td>
                                        <Table.Td>{displayValues(capability.listeners)}</Table.Td>
                                        <Table.Td>
                                            <Text size='xs'>Architecture: {displayValues(capability.architectures)}</Text>
                                            <Text size='xs'>Mode: {displayValues(capability.modes)}</Text>
                                        </Table.Td>
                                        <Table.Td>{LIVE_VALIDATION_LABELS[capability.liveValidation]}</Table.Td>
                                    </Table.Tr>
                                ))}
                            </Table.Tbody>
                        </Table>
                    </TableScrollRegion>
                    {!matrix.capabilities.some(capability => capability.status === 'live_verified') ? (
                        <Box>
                            <Text size='xs' c='dimmed'>
                                No capability currently claims live verification. That state remains reserved for
                                dated real-host evidence.
                            </Text>
                        </Box>
                    ) : null}
                </>
            ) : null}
        </Stack>
    );
};

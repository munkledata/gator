import React from 'react';
import { ActionIcon, Table, Tooltip } from '@mantine/core';
import { FiTrash } from 'app/components/UiIcon';
import type { DeviceItem } from '../../slices/DevicesSlice';
import { TableScrollRegion } from '../TableScrollRegion';
import { TableHeader } from '../TableHeader';


interface DevicesTableProps {
    devices: ReadonlyArray<DeviceItem>;
    pendingRemovalId?: string | null;
    onRemove: (device: DeviceItem) => void;
}

export const DevicesTable = ({
    devices,
    pendingRemovalId = null,
    onRemove
}: DevicesTableProps): React.JSX.Element => {
    return (
        <TableScrollRegion label='Devices table'>
            <Table>
                <Table.Caption>Devices registered for push notifications</Table.Caption>
                <TableHeader columns={['Name', 'ID', 'Provider', 'Registered', 'Last Active', 'Actions']} />
                <Table.Tbody>
                    {devices.map(item => (
                        <Table.Tr key={item.id}>
                            <Table.Td style={{ wordBreak: 'break-all' }}>{item.name}</Table.Td>
                            <Table.Td style={{ wordBreak: 'break-all' }}>{item.id}</Table.Td>
                            <Table.Td>{item.provider === 'fcm' ? 'FCM' : 'Web Push'}</Table.Td>
                            <Table.Td>{new Date(item.createdAt).toLocaleString()}</Table.Td>
                            <Table.Td>{item.lastActiveAt == null ? 'Never' : new Date(item.lastActiveAt).toLocaleString()}</Table.Td>
                            <Table.Td>
                                <Tooltip label='Remove notification registration' position='bottom' withArrow>
                                    <ActionIcon
                                        type='button'
                                        variant='subtle'
                                        color='gray'
                                        aria-label={`Remove notification registration for ${item.name} (${item.id})`}
                                        disabled={pendingRemovalId !== null}
                                        onClick={() => onRemove(item)}
                                    >
                                        <FiTrash aria-hidden='true' focusable='false' />
                                    </ActionIcon>
                                </Tooltip>
                            </Table.Td>
                        </Table.Tr>
                    ))}
                </Table.Tbody>
            </Table>
        </TableScrollRegion>
    );
};

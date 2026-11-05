import React from 'react';
import {
    Table,
    Flex,
    Group,
    Text
} from '@mantine/core';
import {
    AiOutlineInfoCircle,
    AiOutlineWarning,
    BiErrorAlt,
    BsCheckAll,
    type IconType
} from 'app/components/UiIcon';
import { NotificationItem } from '../../slices/NotificationsSlice';
import { TableScrollRegion } from '../TableScrollRegion';

const AlertTypeIcon: NodeJS.Dict<IconType> = {
    warn: AiOutlineWarning,
    info: AiOutlineInfoCircle,
    error: BiErrorAlt
};

const AlertTypeLabel: NodeJS.Dict<string> = {
    warn: 'Warning',
    info: 'Information',
    error: 'Error'
};

export const NotificationsTable = ({ notifications }: { notifications: Array<NotificationItem> }): React.JSX.Element => {
    return (
        <TableScrollRegion label='Notifications table'>
            <Table>
                <Table.Caption>
                    Alerts record warnings, errors, and recovery information from the server.
                    Review them when troubleshooting; recurring or unresolved errors may need attention.
                    They are kept in memory, so restarting Gator clears them.
                </Table.Caption>
                <Table.Thead>
                    <Table.Tr>
                        <Table.Th>Type</Table.Th>
                        <Table.Th>Notification</Table.Th>
                        <Table.Th>Time / Read</Table.Th>
                    </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                    {notifications.map(item => {
                        const AlertIcon = AlertTypeIcon[item.type] ?? AiOutlineWarning;
                        const alertLabel = AlertTypeLabel[item.type] ?? 'Alert';
                        const isRead = item.read ?? false;
                        return (
                            <Table.Tr key={item.id} c={isRead ? 'dimmed' : undefined}>
                                <Table.Td style={{ verticalAlign: 'baseline' }}>
                                    <Group gap='xs' wrap='nowrap'>
                                        <AlertIcon size={24} aria-hidden={true} focusable='false' />
                                        <Text>{alertLabel}</Text>
                                    </Group>
                                </Table.Td>
                                <Table.Td style={{ verticalAlign: 'baseline' }}>{item.message}</Table.Td>
                                <Table.Td style={{ verticalAlign: 'baseline' }}>
                                    <Flex direction="row" justify="flex-end" align="center" gap='xs'>
                                        <Text mr={4}>{item.timestamp.toLocaleString()}</Text>
                                        {isRead ? <BsCheckAll size={24} aria-hidden={true} focusable='false' /> : null}
                                        <Text>{isRead ? 'Read' : 'Unread'}</Text>
                                    </Flex>

                                </Table.Td>
                            </Table.Tr>
                        );
                    })}
                </Table.Tbody>
            </Table>
        </TableScrollRegion>
    );
};

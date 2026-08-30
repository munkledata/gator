import React from 'react';
import { ActionIcon, Box, Group, Table, Text, Tooltip } from '@mantine/core';
import {
    AiOutlineCheck,
    BsTrash,
    FiEdit2,
    IoIosTimer,
    MdErrorOutline,
    VscDebugStart,
    type IconType
} from 'app/components/UiIcon';
import { intervalTypeToLabel } from 'app/constants';
import type { ScheduledMessage } from 'app/utils/ScheduledMessagesApi';
import { TableScrollRegion } from '../TableScrollRegion';

const statusMap: Record<ScheduledMessage['status'], { icon: IconType; label: string }> = {
    pending: { icon: IoIosTimer, label: 'Pending' },
    sending: { icon: VscDebugStart, label: 'Sending' },
    sent: { icon: AiOutlineCheck, label: 'Sent' },
    failed: { icon: MdErrorOutline, label: 'Failed' }
};

function schedulePresentation(item: ScheduledMessage): { label: string; detail: string } {
    if (!item.schedule || item.schedule.type === 'once') {
        return { label: 'one-time', detail: 'Sends once' };
    }
    const interval = item.schedule.interval ?? 1;
    const intervalLabel = item.schedule.intervalType
        ? intervalTypeToLabel[item.schedule.intervalType]
        : null;
    return {
        label: 'recurring',
        detail: intervalLabel ? `Every ${interval} ${intervalLabel}` : 'Recurring schedule'
    };
}

export const ScheduledMessagesTable = ({
    messages,
    onEdit,
    onDelete
}: {
    messages: ReadonlyArray<ScheduledMessage>;
    onEdit?: (message: ScheduledMessage) => void;
    onDelete?: (messageId: string) => void;
}): React.JSX.Element => (
    <TableScrollRegion label='Scheduled messages table'>
        <Table>
            <Table.Caption>Scheduled messages and their delivery status</Table.Caption>
            <Table.Thead>
                <Table.Tr>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Method</Table.Th>
                    <Table.Th>Message</Table.Th>
                    <Table.Th>Scheduled For</Table.Th>
                    <Table.Th>Schedule Type</Table.Th>
                    <Table.Th>Actions</Table.Th>
                </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
                {messages.map(item => {
                    const status = statusMap[item.status];
                    const StatusIcon = status.icon;
                    const statusLabel = status.label;
                    const statusDetail = item.error ?? (
                        item.status === 'sent' && item.sentAt
                            ? `Sent at ${new Date(item.sentAt).toLocaleString()}`
                            : null
                    );
                    const schedule = schedulePresentation(item);
                    const messageText = item.text || (item.attachmentName ? `📎 ${item.attachmentName}` : 'No text');

                    return (
                        <Table.Tr key={item.id}>
                            <Table.Td>
                                <Group gap='xs' wrap='nowrap' align='flex-start'>
                                    <StatusIcon aria-hidden='true' />
                                    <Box>
                                        <Text>{statusLabel}</Text>
                                        {statusDetail ? (
                                            <Text fz='xs' c={item.error ? 'red' : 'dimmed'}>
                                                {statusDetail}
                                            </Text>
                                        ) : null}
                                    </Box>
                                </Group>
                            </Table.Td>
                            <Table.Td>
                                <Text>{item.method ?? 'default'}</Text>
                            </Table.Td>
                            <Table.Td>
                                <Text>{messageText}</Text>
                                <Text fz="xs" c="dimmed">To: {item.chatGuid}</Text>
                            </Table.Td>
                            <Table.Td>
                                <Text>{new Date(item.scheduledFor).toLocaleString()}</Text>
                            </Table.Td>
                            <Table.Td>
                                <Text>{schedule.label}</Text>
                                <Text fz="xs" c="dimmed">{schedule.detail}</Text>
                            </Table.Td>
                            <Table.Td>
                                <Group gap="xs" wrap="nowrap">
                                    {item.status === 'pending' && onEdit ? (
                                        <Tooltip label="Edit" withArrow>
                                            <ActionIcon
                                                type="button"
                                                aria-label={`Edit scheduled message ${messageText}`}
                                                variant="subtle"
                                                onClick={() => onEdit(item)}
                                            >
                                                <FiEdit2 aria-hidden={true} focusable="false" />
                                            </ActionIcon>
                                        </Tooltip>
                                    ) : null}
                                    <Tooltip label="Delete" withArrow>
                                        <ActionIcon
                                            type="button"
                                            aria-label={`Delete scheduled message ${messageText}`}
                                            variant="subtle"
                                            disabled={!onDelete}
                                            onClick={() => onDelete?.(item.id)}
                                        >
                                            <BsTrash aria-hidden={true} focusable="false" />
                                        </ActionIcon>
                                    </Tooltip>
                                </Group>
                            </Table.Td>
                        </Table.Tr>
                    );
                })}
            </Table.Tbody>
        </Table>
    </TableScrollRegion>
);

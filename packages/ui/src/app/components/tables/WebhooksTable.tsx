import React from 'react';
import { isPublicHttpsUrl } from '@bluebubbles/admin-contract';
import { ActionIcon, Group, Table, Text, Tooltip } from '@mantine/core';
import { AiOutlineEdit, FiTrash } from 'app/components/UiIcon';
import type { WebhookItem } from '../../utils/WebhooksApi';
import { webhookEventValueToLabel } from '../../utils/GenericUtils';
import { TableScrollRegion } from '../TableScrollRegion';

export const WebhooksTable = ({
    webhooks,
    onEdit,
    onDelete
}: {
    webhooks: ReadonlyArray<WebhookItem>;
    onEdit?: (webhook: WebhookItem) => void;
    onDelete?: (webhook: WebhookItem) => void;
}): React.JSX.Element => (
    <TableScrollRegion label="Webhooks table">
        <Table>
            <Table.Caption>
                These callbacks receive Gator events. Last delivered is the last time the receiver accepted an event
                (updated at most once a minute). A time saved by an older version of Gator can be from an attempt that
                failed; the next accepted delivery replaces it. When deliveries keep failing, Gator writes a warning to
                its log and shows webhooks as degraded in the service status on the Home page.
            </Table.Caption>
            <Table.Thead>
                <Table.Tr>
                    <Table.Th>URL</Table.Th>
                    <Table.Th>Event Subscriptions</Table.Th>
                    <Table.Th>Signing Secret</Table.Th>
                    <Table.Th>Last delivered</Table.Th>
                    <Table.Th>Actions</Table.Th>
                </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
                {webhooks.map(item => (
                    <Table.Tr key={item.id}>
                        <Table.Td>
                            <Text>{item.url}</Text>
                            {!isPublicHttpsUrl(item.url) ? (
                                <Text size="xs" fw={600}>
                                    Delivery blocked by current policy. Edit to a public HTTPS URL or delete this legacy
                                    webhook.
                                </Text>
                            ) : null}
                        </Table.Td>
                        <Table.Td>{item.events.map(webhookEventValueToLabel).join(', ')}</Table.Td>
                        <Table.Td>
                            <Text>{item.secretConfigured ? 'Configured' : 'Not configured'}</Text>
                        </Table.Td>
                        <Table.Td>
                            {/* A blocked row is never delivered, even if an older version saved a time for it. */}
                            {item.lastUsedAt === null || !isPublicHttpsUrl(item.url)
                                ? 'Never'
                                : new Date(item.lastUsedAt).toLocaleString()}
                        </Table.Td>
                        <Table.Td>
                            <Group gap="xs" wrap="nowrap" justify="flex-end">
                                {onEdit ? (
                                    <Tooltip label="Edit" position="bottom" withArrow>
                                        <ActionIcon
                                            type="button"
                                            variant="subtle"
                                            color="gray"
                                            aria-label={`Edit webhook ${item.url}`}
                                            onClick={() => onEdit(item)}
                                        >
                                            <AiOutlineEdit aria-hidden={true} />
                                        </ActionIcon>
                                    </Tooltip>
                                ) : null}
                                <Tooltip label="Delete" position="bottom" withArrow>
                                    <ActionIcon
                                        type="button"
                                        variant="subtle"
                                        color="gray"
                                        aria-label={`Delete webhook ${item.url}`}
                                        disabled={!onDelete}
                                        onClick={() => onDelete?.(item)}
                                    >
                                        <FiTrash aria-hidden={true} />
                                    </ActionIcon>
                                </Tooltip>
                            </Group>
                        </Table.Td>
                    </Table.Tr>
                ))}
            </Table.Tbody>
        </Table>
    </TableScrollRegion>
);

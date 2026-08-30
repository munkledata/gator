import React from 'react';
import { Table } from '@mantine/core';
import { LogItem } from '../../slices/LogsSlice';
import { LOG_LEVEL_COLORS } from '../../../theme';
import { TableScrollRegion } from '../TableScrollRegion';

const logLevelLabel = (type: string): string => {
    if (type === 'fatal') return 'Fatal';
    if (type === 'error') return 'Error';
    if (type === 'warn') return 'Warning';
    if (type === 'debug') return 'Debug';
    if (type === 'trace') return 'Trace';
    if (type === 'info') return 'Info';
    return 'Other';
};

export const LogsTable = ({ logs, caption }: { logs: Array<LogItem>, caption?: string }): React.JSX.Element => {
    const getLogRow = (item: LogItem) => {
        let textColor = 'auto';
        let textWeight = 'normal';
        if (item.type === 'error' || item.type === 'fatal') {
            textColor = LOG_LEVEL_COLORS.error;
            textWeight = '600';
        } else if (item.type === 'warn') {
            textColor = LOG_LEVEL_COLORS.warning;
            textWeight = '500';
        } else if (item.type === 'debug' || item.type === 'trace') {
            textColor = LOG_LEVEL_COLORS.debug;
        }

        return (
            <Table.Tr key={item.id}>
                <Table.Td>{logLevelLabel(item.type)}</Table.Td>
                <Table.Td c={textColor} fw={textWeight} style={{ wordBreak: 'break-word' }}>{item.message}</Table.Td>
                <Table.Td>{item.timestamp.toLocaleString()}</Table.Td>
            </Table.Tr>
        );
    };

    return (
        <TableScrollRegion label='Logs table'>
            <Table>
                <Table.Caption>{caption ?? 'Logs will stream in as they come in'}</Table.Caption>
                <Table.Thead>
                    <Table.Tr>
                        <Table.Th>Level</Table.Th>
                        <Table.Th>Log</Table.Th>
                        <Table.Th>Timestamp</Table.Th>
                    </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                    {logs.map(item => getLogRow(item))}
                </Table.Tbody>
            </Table>
        </TableScrollRegion>
    );
};

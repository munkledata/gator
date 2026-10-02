import React from 'react';
import { Table } from '@mantine/core';

export const TableHeader = ({ columns }: { columns: readonly string[] }): React.JSX.Element => (
    <Table.Thead>
        <Table.Tr>
            {columns.map(column => <Table.Th key={column}>{column}</Table.Th>)}
        </Table.Tr>
    </Table.Thead>
);

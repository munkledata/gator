import React from 'react';
import {
    Table,
    Badge,
    Box
} from '@mantine/core';
import { ImageFromData } from '../ImageFromData';


export interface ContactAddress {
    address: string;
    id?: number;
};

export interface ContactItem {
    phoneNumbers: ContactAddress[];
    emails: ContactAddress[];
    firstName: string;
    lastName: string;
    displayName: string;
    birthday: string;
    avatar: string;
    id: string;
    sourceType: string;
}


// Read-only: Gator serves the Mac's address book but does not write to it, so this table
// only displays contacts (the create/edit/delete/import UI was removed — it silently no-op'd).
export const ContactsTable = ({
    contacts
}: {
    contacts: Array<ContactItem>
}): JSX.Element => {
    return (
        <Box>
            <Table>
                <Table.Thead>
                    <Table.Tr>
                        <Table.Th>Avatar</Table.Th>
                        <Table.Th>Display Name</Table.Th>
                        <Table.Th>Addresses</Table.Th>
                    </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                    {contacts.map(item => {
                        const name = (item.displayName && item.displayName.length > 0)
                            ? item.displayName
                            : [item?.firstName, item?.lastName].filter((e) => e && e.length > 0).join(' ');
                        const addresses = [
                            ...(item.phoneNumbers ?? []).map(e => e.address),
                            ...(item.emails ?? []).map(e => e.address)
                        ];
                        return (
                            <Table.Tr key={`${item.sourceType}-${item.id}-${name}-${addresses.join('_')}`}>
                                <Table.Td>
                                    <Box ml={12}>
                                        {(item?.avatar && item.avatar.length > 0) ? (
                                            <ImageFromData data={item.avatar} height={24} width={24} style={{ borderRadius: 24 }} />
                                        ) : (
                                            <Badge>N/A</Badge>
                                        )}
                                    </Box>
                                </Table.Td>
                                <Table.Td>{name}</Table.Td>
                                <Table.Td>{addresses.map((addr) => (
                                    <Badge ml={8} key={`${name}-${addr}-${addresses.length}`}>{addr}</Badge>
                                ))}</Table.Td>
                            </Table.Tr>
                        );
                    })}
                </Table.Tbody>
            </Table>
        </Box>
    );
};

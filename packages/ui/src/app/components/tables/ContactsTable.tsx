import React, { useEffect, useState } from 'react';
import {
    Table,
    Badge,
    Box
} from '@mantine/core';
import { apiClient } from 'lib/apiClient';
import type { Contact } from '@bluebubbles/admin-contract';
import { TableScrollRegion } from '../TableScrollRegion';

export type ContactItem = Contact;

const ContactAvatar = ({ contact }: { contact: ContactItem }): React.JSX.Element => {
    const [src, setSrc] = useState<string | null>(null);

    useEffect(() => {
        if (!contact.hasAvatar || !contact.avatarEtag) {
            setSrc(null);
            return;
        }
        let active = true;
        let objectUrl: string | null = null;
        const query = new URLSearchParams({ size: 'thumb', etag: contact.avatarEtag });
        const path = `/api/v1/contact/${encodeURIComponent(contact.id)}/avatar?${query.toString()}`;
        void apiClient.requestBlob(path).then(blob => {
            if (!active) return;
            objectUrl = URL.createObjectURL(blob);
            setSrc(objectUrl);
        }).catch(() => {
            if (active) setSrc(null);
        });
        return () => {
            active = false;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [contact.id, contact.hasAvatar, contact.avatarEtag]);

    return src
        ? <img src={src} height={24} width={24} style={{ borderRadius: 24 }} alt='' />
        : <Badge color='gator' autoContrast>N/A</Badge>;
};


// Read-only: Gator serves the Mac's address book but does not write to it, so this table
// only displays contacts (the create/edit/delete/import UI was removed — it silently no-op'd).
export const ContactsTable = ({
    contacts
}: {
    contacts: Array<ContactItem>
}): React.JSX.Element => {
    return (
        <TableScrollRegion label='Contacts table'>
            <Table>
                <Table.Caption>Contacts available to connected Gator clients</Table.Caption>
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
                            ...item.phoneNumbers,
                            ...item.emails
                        ];
                        return (
                            <Table.Tr key={item.id}>
                                <Table.Td>
                                    <Box ml={12}>
                                        <ContactAvatar contact={item} />
                                    </Box>
                                </Table.Td>
                                <Table.Td>{name || 'Unnamed contact'}</Table.Td>
                                <Table.Td>{addresses.map((addr) => (
                                    <Badge color='gator' autoContrast ml={8} key={`${name}-${addr}-${addresses.length}`}>
                                        {addr}
                                    </Badge>
                                ))}</Table.Td>
                            </Table.Tr>
                        );
                    })}
                </Table.Tbody>
            </Table>
        </TableScrollRegion>
    );
};

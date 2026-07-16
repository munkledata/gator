import React, { useEffect, useState } from 'react';
import { invoke } from 'lib/apiClient';
import {
    Box,
    Divider,
    Flex,
    Stack,
    Group,
    Text,
    Popover,
    Loader,
    TextInput,
    Menu,
    Button,
    Pagination
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { AiOutlineInfoCircle, AiOutlineSearch } from 'react-icons/ai';
import { BsChevronDown, BsUnlockFill } from 'react-icons/bs';
import { BiRefresh } from 'react-icons/bi';
import { ContactItem, ContactsTable } from 'app/components/tables/ContactsTable';
import { showSuccessToast } from 'app/utils/ToastUtils';
import { waitMs } from 'app/utils/GenericUtils';

const perPage = 25;

const buildIdentifier = (contact: ContactItem) => {
    return [
        contact.firstName ?? '', contact.lastName ?? '',
        (contact.phoneNumbers ?? []).map((e) => e.address.replaceAll(/[^a-zA-Z0-9_]/gi, '')).join('|'),
        (contact.emails ?? []).map((e) => e.address.replaceAll(/[^a-zA-Z0-9_]/gi, '')).join('|'),
        contact.displayName ?? ''
    ].join(' ').toLowerCase();
};

const getPermissionColor = (status: string | null): string => {
    if (!status) return 'yellow';
    if (status === 'Authorized') return 'green';
    return 'red';
};

export const ContactsLayout = (): JSX.Element => {
    const [search, setSearch] = useState('' as string);
    const [isLoading, { close: setLoadingOff }] = useDisclosure(true);
    const [contacts, setContacts] = useState([] as any[]);
    const [permission, setPermission] = useState((): string | null => {
        return null;
    });

    let filteredContacts = contacts;
    if (search && search.length > 0) {
        filteredContacts = filteredContacts.filter((c) => buildIdentifier(c).includes(search.toLowerCase()));
    }

    const [currentPage, setCurrentPage] = useState(1);
    const pagesCount = Math.ceil(filteredContacts.length / perPage);

    const refreshPermissionStatus = async (): Promise<void> => {
        setPermission(null);
        await waitMs(500);
        invoke('contact-permission-status').then((status: string) => {
            setPermission(status);
        }).catch(() => {
            setPermission('Unknown');
        });
    };

    const requestContactPermission = async (): Promise<void> => {
        setPermission(null);
        invoke('request-contact-permission', true).then((status: string) => {
            setPermission(status);
        }).catch(() => {
            setPermission('Unknown');
        });
    };

    const loadContacts = (showToast = false, extraProps: string[] = ['contactThumbnailImage']) => {
        invoke('get-contacts', extraProps).then((contactList: any[]) => {
            setContacts(contactList.map((e: any) => {
                // Patch the ID as a string
                e.id = String(e.id);
                return e;
            }));
            setLoadingOff();
        }).catch(() => {
            setLoadingOff();
        });

        if (showToast) {
            showSuccessToast({
                id: 'contacts',
                description: 'Successfully refreshed Contacts!'
            });
        }
    };

    useEffect(() => {
        loadContacts();
        refreshPermissionStatus();
    }, []);

    const getEmptyContent = () => {
        const wrap = (child: JSX.Element) => {
            return (
                <section style={{marginTop: 20}}>
                    {child}
                </section>
            );
        };

        if (isLoading) {
            return wrap(<Loader />);
        }

        if (contacts.length === 0) {
            return wrap(<Text fz="md">Gator found no contacts in your Mac's Address Book!</Text>);
        }

        return null;
    };

    const filterContacts = () => {
        return filteredContacts.slice((currentPage - 1) * perPage, currentPage * perPage);
    };

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                <Text fz='2xl'>Controls</Text>
                <Divider orientation='horizontal' />
                <Box>
                    <Menu>
                        <Menu.Target>
                            <Button
                                variant="default"
                                rightSection={<BsChevronDown />}
                                w="12em"
                                mr={20}
                            >
                                Manage
                            </Button>
                        </Menu.Target>
                        <Menu.Dropdown>
                            <Menu.Item leftSection={<BiRefresh />} onClick={() => loadContacts(true)}>
                                Refresh Contacts
                            </Menu.Item>
                        </Menu.Dropdown>
                    </Menu>
                    <Menu>
                        <Menu.Target>
                            <Button
                                variant="default"
                                rightSection={<BsChevronDown />}
                                w="12em"
                                mr={20}
                            >
                                Permissions
                            </Button>
                        </Menu.Target>
                        <Menu.Dropdown>
                            <Menu.Item leftSection={<BiRefresh />} onClick={() => refreshPermissionStatus()}>
                                Refresh Permission Status
                            </Menu.Item>
                            {(permission !== null && permission !== 'Authorized') ? (
                                <Menu.Item leftSection={<BsUnlockFill />} onClick={() => requestContactPermission()}>
                                    Request Permission
                                </Menu.Item>
                            ) : null}
                        </Menu.Dropdown>
                    </Menu>
                    <Text style={{ verticalAlign: 'middle' }}>
                        Status: <Text c={getPermissionColor(permission)}>
                            {permission ? permission : 'Checking...'}
                        </Text>
                    </Text>
                </Box>
            </Stack>
            <Stack p={20}>
                <Flex direction='row' justify='flex-start' align='center'>
                    <Text fz='2xl'>Contacts ({filteredContacts.length})</Text>
                    <Popover withArrow>
                        <Popover.Target>
                            <Box ml={8}>
                                <AiOutlineInfoCircle />
                            </Box>
                        </Popover.Target>
                        <Popover.Dropdown>
                            <Text fw={600} mb="xs">Information</Text>
                            <Box>
                                <Text>
                                    These are the contacts on your macOS device that Gator knows about,
                                    and will serve to any clients that want to know about them. Gator reads
                                    your Mac's Address Book — it does not modify it.
                                </Text>
                            </Box>
                        </Popover.Dropdown>
                    </Popover>
                </Flex>
                <Divider orientation='horizontal' />
                <Flex direction='row' justify='flex-end' align='center' pt={12}>
                    <Box w="xxs">
                        <Box style={{ pointerEvents: 'none' }}>
                            <AiOutlineSearch color='var(--mantine-color-dark-2)' />
                        </Box>
                        <TextInput
                            placeholder='Search Contacts'
                            onChange={(e: any) => {
                                if (currentPage > 1) {
                                    setCurrentPage(1);
                                }

                                setSearch(e.target.value);
                            }}
                            value={search}
                        />
                    </Box>
                </Flex>
                <Flex justify="center" align="center">
                    {getEmptyContent()}
                </Flex>
                {(contacts.length > 0) ? (
                    <ContactsTable contacts={filterContacts()} />
                ) : null}
                <Group justify="center" pt={2}>
                    <Pagination
                        total={pagesCount}
                        value={currentPage}
                        onChange={setCurrentPage}
                    />
                </Group>
            </Stack>
        </Box>
    );
};

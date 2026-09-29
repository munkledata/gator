import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    Box,
    Divider,
    Flex,
    Stack,
    Text,
    Popover,
    Loader,
    TextInput,
    Menu,
    Button,
    ActionIcon
} from '@mantine/core';
import {
    AiOutlineInfoCircle,
    AiOutlineSearch,
    BiRefresh,
    BsChevronDown,
    BsUnlockFill
} from 'app/components/UiIcon';
import { ApiError, isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { ContactItem, ContactsTable } from 'app/components/tables/ContactsTable';
import { showErrorToast, showSuccessToast } from 'app/utils/ToastUtils';
import {
    getContactPermissionStatus,
    getContacts,
    requestContactPermission,
    type ContactPermissionStatus
} from 'app/utils/IpcUtils';
import { PageTitle, SectionTitle } from 'app/components/PageHeading';
import { PagePagination } from 'app/components/PagePagination';

const perPage = 25;
const CONTACTS_VISIBLE_TIMEOUT_MS = 4_000;
const CONTACTS_VISIBLE_TIMEOUT = Symbol('contacts-visible-timeout');

/**
 * Bound visible loading without claiming that the uncancellable physical read stopped. Promise.race
 * keeps observing that read after the timeout, but its late settlement cannot regain caller authority.
 * The caller's existing generation fence still orders overlapping logical loads.
 */
const withContactsVisibleTimeout = async <T,>(request: Promise<T>): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(CONTACTS_VISIBLE_TIMEOUT), CONTACTS_VISIBLE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([request, timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

const buildIdentifier = (contact: ContactItem) => {
    const addresses = [...contact.phoneNumbers, ...contact.emails];
    return [
        contact.firstName ?? '', contact.lastName ?? '',
        ...addresses,
        ...addresses.map(address => address.replaceAll(/[^a-zA-Z0-9_]/gi, '')),
        contact.displayName ?? ''
    ].join(' ').toLowerCase();
};

type PermissionViewStatus = ContactPermissionStatus | 'unknown' | null;

const getPermissionColor = (status: PermissionViewStatus): string => {
    if (!status) return 'yellow';
    if (status === 'authorized') return 'green';
    return 'red';
};

const getPermissionLabel = (status: PermissionViewStatus): string => {
    if (status === null) return 'Checking...';
    if (status === 'not determined') return 'Not Determined';
    return status.charAt(0).toUpperCase() + status.slice(1);
};

const getPermissionGuidance = (status: PermissionViewStatus, canRequestPermission: boolean): string | null => {
    if (status === null || status === 'authorized') return null;
    if (status === 'not determined') {
        return canRequestPermission
            ? 'Choose Permissions > Request Permission to ask macOS for Contacts access.'
            : 'Open this dashboard in the Gator desktop app on the server Mac, then choose Permissions > Request Permission.';
    }
    if (status === 'denied') {
        return 'Enable Gator in System Settings > Privacy & Security > Contacts, then choose Permissions > Refresh Permission Status.';
    }
    if (status === 'restricted') {
        return 'Contacts access is restricted by macOS policy. Ask the Mac administrator to allow it, then refresh the permission status.';
    }
    return 'Gator could not read the Mac Contacts permission status. Choose Permissions > Refresh Permission Status. If this continues, review local diagnostics in the desktop app.';
};

export const ContactsLayout = (): React.JSX.Element => {
    const canRequestPermission = isAdminRouteBridgeAvailable();
    const [search, setSearch] = useState('' as string);
    const [isLoading, setIsLoading] = useState(true);
    const activeLoads = useRef(0);
    const loadGenerationRef = useRef(0);
    const manualErrorFocusGenerationRef = useRef<number | null>(null);
    const loadErrorRef = useRef<HTMLParagraphElement | null>(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const permissionsButtonRef = useRef<HTMLButtonElement | null>(null);
    const permissionGenerationRef = useRef(0);
    const permissionMountedRef = useRef(true);
    const permissionPromptInFlightRef = useRef(false);
    const [manageMenuOpen, setManageMenuOpen] = useState(false);
    const [permissionsMenuOpen, setPermissionsMenuOpen] = useState(false);
    const [permissionPromptInFlight, setPermissionPromptInFlight] = useState(false);
    const [contacts, setContacts] = useState<ContactItem[]>([]);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [permission, setPermission] = useState((): PermissionViewStatus => {
        return null;
    });
    const permissionGuidance = getPermissionGuidance(permission, canRequestPermission);

    let filteredContacts = contacts;
    if (search && search.length > 0) {
        const query = search.trim().toLowerCase();
        const normalizedQuery = query.replaceAll(/[^a-zA-Z0-9_]/gi, '');
        filteredContacts = filteredContacts.filter(contact => {
            const identifier = buildIdentifier(contact);
            return identifier.includes(query) || (normalizedQuery.length > 0 && identifier.includes(normalizedQuery));
        });
    }

    const [currentPage, setCurrentPage] = useState(1);
    const pagesCount = Math.ceil(filteredContacts.length / perPage);

    useEffect(() => {
        const lastAvailablePage = Math.max(1, pagesCount);
        setCurrentPage(page => Math.min(page, lastAvailablePage));
    }, [pagesCount]);

    const runPermissionRequest = useCallback(async (
        request: () => Promise<ContactPermissionStatus>,
        manual: boolean
    ): Promise<void> => {
        const generation = ++permissionGenerationRef.current;
        if (manual) {
            setPermissionsMenuOpen(false);
            permissionsButtonRef.current?.focus({ preventScroll: true });
        }
        setPermission(null);
        try {
            const result = await request();
            if (permissionMountedRef.current && permissionGenerationRef.current === generation) {
                setPermission(result);
            }
        } catch {
            if (permissionMountedRef.current && permissionGenerationRef.current === generation) {
                setPermission('unknown');
            }
        }
    }, []);

    const refreshPermissionStatus = useCallback((manual = false): Promise<void> => {
        return runPermissionRequest(
            () => withContactsVisibleTimeout(getContactPermissionStatus()),
            manual
        );
    }, [runPermissionRequest]);

    const requestPermission = async (): Promise<void> => {
        if (!canRequestPermission || permissionPromptInFlightRef.current) return;
        permissionPromptInFlightRef.current = true;
        setPermissionPromptInFlight(true);
        try {
            await runPermissionRequest(requestContactPermission, true);
        } finally {
            permissionPromptInFlightRef.current = false;
            if (permissionMountedRef.current) setPermissionPromptInFlight(false);
        }
    };

    const loadContacts = useCallback(async (
        showToast = false,
        focusManualError = false
    ): Promise<void> => {
        loadGenerationRef.current += 1;
        const generation = loadGenerationRef.current;
        manualErrorFocusGenerationRef.current = focusManualError ? generation : null;
        if (focusManualError) {
            setManageMenuOpen(false);
            manageButtonRef.current?.focus({ preventScroll: true });
        }
        if (document.activeElement === loadErrorRef.current) {
            manageButtonRef.current?.focus({ preventScroll: true });
        }
        activeLoads.current += 1;
        setIsLoading(true);
        setLoadError(null);
        try {
            const listed = await withContactsVisibleTimeout(getContacts());
            if (generation !== loadGenerationRef.current) return;
            setContacts(listed);
            if (showToast) {
                showSuccessToast({ id: 'contacts', description: 'Successfully refreshed Contacts!' });
            }
            if (manualErrorFocusGenerationRef.current === generation) {
                manualErrorFocusGenerationRef.current = null;
            }
        } catch (error: unknown) {
            if (generation !== loadGenerationRef.current) return;
            const checkedDescription = error instanceof ApiError ? error.message : null;
            setLoadError(checkedDescription ?? 'The address book is temporarily unavailable');
            if (showToast) {
                showErrorToast({
                    id: 'contacts',
                    description: checkedDescription ?? 'Could not refresh Contacts. Try again.'
                });
            }
        } finally {
            activeLoads.current = Math.max(0, activeLoads.current - 1);
            if (activeLoads.current === 0) setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (
            !isLoading &&
            loadError &&
            manualErrorFocusGenerationRef.current === loadGenerationRef.current
        ) {
            manualErrorFocusGenerationRef.current = null;
            loadErrorRef.current?.focus({ preventScroll: true });
        }
    }, [isLoading, loadError]);

    useEffect(() => {
        permissionMountedRef.current = true;
        void loadContacts();
        void refreshPermissionStatus();
        return () => {
            permissionMountedRef.current = false;
            permissionGenerationRef.current += 1;
        };
    }, [loadContacts, refreshPermissionStatus]);

    const getEmptyContent = () => {
        const wrap = (child: React.JSX.Element) => {
            return (
                <section style={{marginTop: 20}}>
                    {child}
                </section>
            );
        };

        if (isLoading) {
            return wrap(<Loader />);
        }

        if (loadError) {
            return wrap(
                <Text ref={loadErrorRef} fz="md" c="red" role="alert" tabIndex={-1}>
                    Could not load contacts: {loadError}. Use Refresh Contacts to try again.
                </Text>
            );
        }

        if (contacts.length === 0) {
            return wrap(<Text fz="md">Gator found no contacts in your Mac's Address Book!</Text>);
        }

        return null;
    };

    const filterContacts = () => {
        const visiblePage = Math.min(currentPage, Math.max(1, pagesCount));
        return filteredContacts.slice((visiblePage - 1) * perPage, visiblePage * perPage);
    };

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20} role='region' aria-label='Contacts directory' aria-busy={isLoading}>
                <PageTitle>Contacts</PageTitle>
                <Divider orientation='horizontal' />
                <Box>
                    <Menu
                        opened={manageMenuOpen}
                        onChange={setManageMenuOpen}
                        returnFocus={false}
                        withInitialFocusPlaceholder={false}
                    >
                        <Menu.Target>
                            <Button
                                ref={manageButtonRef}
                                type='button'
                                variant="default"
                                rightSection={<BsChevronDown aria-hidden='true' focusable='false' />}
                                w="12em"
                                mr={20}
                            >
                                Manage
                            </Button>
                        </Menu.Target>
                        <Menu.Dropdown>
                            <Menu.Item
                                type='button'
                                leftSection={<BiRefresh aria-hidden='true' focusable='false' />}
                                onClick={() => void loadContacts(true, true)}
                            >
                                Refresh Contacts
                            </Menu.Item>
                        </Menu.Dropdown>
                    </Menu>
                    <Menu
                        opened={permissionsMenuOpen}
                        onChange={setPermissionsMenuOpen}
                        returnFocus={false}
                        withInitialFocusPlaceholder={false}
                    >
                        <Menu.Target>
                            <Button
                                ref={permissionsButtonRef}
                                type='button'
                                variant="default"
                                rightSection={<BsChevronDown aria-hidden='true' focusable='false' />}
                                w="12em"
                                mr={20}
                            >
                                Permissions
                            </Button>
                        </Menu.Target>
                        <Menu.Dropdown>
                            <Menu.Item
                                type='button'
                                leftSection={<BiRefresh aria-hidden='true' focusable='false' />}
                                onClick={() => void refreshPermissionStatus(true)}
                            >
                                Refresh Permission Status
                            </Menu.Item>
                            {(
                                canRequestPermission &&
                                !permissionPromptInFlight &&
                                permission === 'not determined'
                            ) ? (
                                <Menu.Item
                                    type='button'
                                    leftSection={<BsUnlockFill aria-hidden='true' focusable='false' />}
                                    onClick={() => void requestPermission()}
                                >
                                    Request Permission
                                </Menu.Item>
                            ) : null}
                        </Menu.Dropdown>
                    </Menu>
                    <Text
                        role='status'
                        aria-live='polite'
                        aria-atomic='true'
                        style={{ verticalAlign: 'middle' }}
                    >
                        Status: <Text span c={getPermissionColor(permission)}>
                            {getPermissionLabel(permission)}
                        </Text>
                    </Text>
                    {permissionGuidance ? (
                        <Text role='note' size='sm' c='dimmed' mt='xs'>
                            {permissionGuidance}
                        </Text>
                    ) : null}
                </Box>
            </Stack>
            <Stack p={20}>
                <Flex direction='row' justify='flex-start' align='center'>
                    <SectionTitle>Contacts ({filteredContacts.length})</SectionTitle>
                    <Popover withArrow>
                        <Popover.Target>
                            <ActionIcon
                                type='button'
                                variant='subtle'
                                ml={8}
                                aria-label='About contacts'
                            >
                                <AiOutlineInfoCircle aria-hidden='true' focusable='false' />
                            </ActionIcon>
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
                    <Box w="100%" maw={350}>
                        <Box style={{ pointerEvents: 'none' }}>
                            <AiOutlineSearch
                                color='var(--mantine-color-dark-2)'
                                aria-hidden='true'
                                focusable='false'
                            />
                        </Box>
                        <TextInput
                            label='Search contacts'
                            placeholder='Search Contacts'
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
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
                <PagePagination
                    total={pagesCount}
                    value={currentPage}
                    onChange={setCurrentPage}
                    justify='center'
                />
            </Stack>
        </Box>
    );
};

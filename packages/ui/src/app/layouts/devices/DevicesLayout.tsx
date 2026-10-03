import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    Box,
    Divider,
    Flex,
    Stack,
    Text,
    Menu,
    Button,
    ActionIcon,
    Popover,
} from '@mantine/core';
import { AiOutlineInfoCircle, BiRefresh, BsChevronDown, FiSend, FiTrash } from 'app/components/UiIcon';
import { DevicesTable } from '../../components/tables/DevicesTable';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { useAppSelector, useAppDispatch } from '../../hooks';
import {
    clear,
    removeById,
    replaceAll as replaceAllDevices,
    type DeviceItem
} from '../../slices/DevicesSlice';
import { clearDevices, getDevices, removeDevice, sendTestNotification } from '../../utils/IpcUtils';
import { PageTitle, SectionTitle } from '../../components/PageHeading';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { DeviceCredentialsPanel } from '../../components/DeviceCredentialsPanel';


const CLEAR_CONFIRMATION =
    'Clear all notification registrations? Clients must register again to receive notifications.<br /><br />' +
    'This does not revoke access. Revoke paired-client credentials or rotate the shared server password to block connections.';
const REMOVE_REGISTRATION_CONFIRMATION =
    'This does not revoke a paired device credential. To block durable access, also revoke ' +
    'the corresponding credential in the Paired Client Credentials section above, or rotate the ' +
    'shared server password for a legacy client.';
const REFRESH_DEVICES_ERROR = 'Failed to refresh devices. Please try again.';
const CLEAR_DEVICES_ERROR = 'Failed to clear notification registrations. Please try again.';
const REMOVE_DEVICE_ERROR = 'Failed to remove the notification registration. Please try again.';
type TestNotificationRequest = ReturnType<typeof sendTestNotification>;
type RemoveRegistrationRequest = {
    id: string;
    request: ReturnType<typeof removeDevice>;
};
type ConfirmationRequest =
    | { kind: 'clearDevices' }
    | { kind: 'removeRegistration'; device: DeviceItem };

// Keep the physical fan-out owned by the loaded UI module, not one route mount. Navigating away and
// back must not make an unresolved request look safe to repeat.
let testNotificationRequest: TestNotificationRequest | null = null;
// Keep list ownership monotonic across route remounts. A GET started in either the old or new mount
// before a confirmed mutation must not be able to restore the removed registration afterward.
let deviceListStateGeneration = 0;
let removeRegistrationRequest: RemoveRegistrationRequest | null = null;

const startTestNotificationRequest = (): TestNotificationRequest => {
    if (testNotificationRequest) return testNotificationRequest;
    let request: TestNotificationRequest;
    try {
        request = sendTestNotification();
    } catch (error) {
        request = Promise.reject(error);
    }
    testNotificationRequest = request;
    const clearRequest = (): void => {
        if (testNotificationRequest === request) testNotificationRequest = null;
    };
    void request.then(clearRequest, clearRequest);
    return request;
};

const startRemoveRegistrationRequest = (id: string): ReturnType<typeof removeDevice> => {
    if (removeRegistrationRequest !== null) {
        if (removeRegistrationRequest.id === id) return removeRegistrationRequest.request;
        return Promise.reject(new Error('A notification registration removal is already pending'));
    }

    let rawRequest: ReturnType<typeof removeDevice>;
    try {
        rawRequest = removeDevice(id);
    } catch (error) {
        rawRequest = Promise.reject(error);
    }
    const request = rawRequest.then(result => {
        if (result.removed !== id) {
            throw new Error('The server confirmed a different notification registration');
        }
        // Invalidate pre-removal list reads before any mounted observer updates Redux.
        deviceListStateGeneration += 1;
        return result;
    });
    const owner = { id, request };
    removeRegistrationRequest = owner;
    const clearRequest = (): void => {
        if (removeRegistrationRequest === owner) removeRegistrationRequest = null;
    };
    void request.then(clearRequest, clearRequest);
    return request;
};

export const DevicesLayout = (): React.JSX.Element => {
    const [requiresConfirmation, confirm] = useState((): ConfirmationRequest | null => {
        return null;
    });
    const alertRef = useRef(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const confirmationFocus = useFocusReturn(manageButtonRef);
    const [manageMenuOpen, setManageMenuOpen] = useState(false);
    const inheritedTestNotificationRef = useRef<TestNotificationRequest | null>(testNotificationRequest);
    const [testNotificationPending, setTestNotificationPending] = useState(
        () => inheritedTestNotificationRef.current !== null
    );
    const observedTestNotificationRef = useRef<TestNotificationRequest | null>(null);
    const inheritedRemovalRef = useRef<RemoveRegistrationRequest | null>(removeRegistrationRequest);
    const observedRemovalRef = useRef<ReturnType<typeof removeDevice> | null>(null);
    const mountedRef = useRef(true);
    const [pendingRemovalId, setPendingRemovalId] = useState<string | null>(
        () => inheritedRemovalRef.current?.id ?? null
    );
    const devices = useAppSelector(state => state.deviceStore.devices);
    const dispatch = useAppDispatch();

    const closeManageMenuAndFocus = (): void => {
        setManageMenuOpen(false);
        manageButtonRef.current?.focus({ preventScroll: true });
    };

    const openClearDevicesConfirmation = (): void => {
        confirmationFocus.captureFocus();
        // The menu item becomes unavailable as the dialog opens, so move focus
        // to the persistent trigger and use it as the reliable return target.
        closeManageMenuAndFocus();
        confirm({ kind: 'clearDevices' });
    };

    const openRemoveRegistrationConfirmation = (device: DeviceItem): void => {
        if (removeRegistrationRequest !== null || requiresConfirmation !== null) return;
        confirmationFocus.captureFocus();
        confirm({ kind: 'removeRegistration', device });
    };

    const refreshDevices = useCallback(async (showToast = true): Promise<void> => {
        const generation = ++deviceListStateGeneration;
        try {
            const result = await getDevices();
            if (!mountedRef.current || generation !== deviceListStateGeneration) return;
            dispatch(replaceAllDevices(result));
            if (showToast) showSuccessToast({ id: 'devices', description: 'Successfully refreshed devices!' });
        } catch {
            if (mountedRef.current && generation === deviceListStateGeneration && showToast) {
                showErrorToast({
                    id: 'devices',
                    description: REFRESH_DEVICES_ERROR
                });
            }
        }
    }, [dispatch]);

    const handleRefreshDevices = (): void => {
        closeManageMenuAndFocus();
        void refreshDevices();
    };

    const purgeDevices = async (): Promise<void> => {
        const result = await clearDevices();
        // A list request started before this confirmed mutation no longer owns the device state.
        deviceListStateGeneration += 1;
        dispatch(clear());
        showSuccessToast({ id: 'devices', description: `Cleared ${result.removed} notification registration(s).` });
    };

    const removeNotificationRegistration = async (): Promise<void> => {
        if (requiresConfirmation?.kind !== 'removeRegistration') {
            throw new Error('No notification registration was selected');
        }
        const { device } = requiresConfirmation;
        if (removeRegistrationRequest !== null) {
            throw new Error('A notification registration removal is already pending');
        }

        setPendingRemovalId(device.id);
        try {
            await startRemoveRegistrationRequest(device.id);
            dispatch(removeById(device.id));
            if (mountedRef.current) {
                showSuccessToast({
                    id: 'devices',
                    description: `Removed the notification registration for ${device.name}.`
                });
            }
        } finally {
            if (mountedRef.current) setPendingRemovalId(null);
        }
    };

    const observeTestNotification = useCallback(async (request: TestNotificationRequest): Promise<void> => {
        if (mountedRef.current) setTestNotificationPending(true);
        try {
            const res = await request;
            if (!mountedRef.current) return;
            if (!res || !res.configured) {
                showErrorToast({ id: 'test-push', description: 'No push provider is configured yet — set up FCM or Web Push first.' });
                return;
            }
            if (res.total === 0) {
                showErrorToast({ id: 'test-push', description: 'No devices are registered to receive a test notification.' });
                return;
            }
            if (res.sent === 0) {
                showErrorToast({ id: 'test-push', description: `Test notification failed for all ${res.total} device(s).` });
            } else if (res.failed > 0) {
                showSuccessToast({ id: 'test-push', description: `Sent to ${res.sent}/${res.total} device(s); ${res.failed} failed.` });
            } else {
                showSuccessToast({ id: 'test-push', description: `Test notification sent to ${res.sent} device(s)!` });
            }
        } catch {
            if (mountedRef.current) {
                showErrorToast({
                    id: 'test-push',
                    description: (
                        'The test notification result could not be confirmed. Some devices may have received it; ' +
                        'check before sending another.'
                    )
                });
            }
        } finally {
            if (observedTestNotificationRef.current === request) {
                observedTestNotificationRef.current = null;
                if (mountedRef.current) setTestNotificationPending(false);
            }
        }
    }, []);

    /** Fire one test push fan-out at a time and report the server's settled result. */
    const handleTestNotification = (): void => {
        if (testNotificationRequest) return;
        closeManageMenuAndFocus();
        const request = startTestNotificationRequest();
        observedTestNotificationRef.current = request;
        void observeTestNotification(request);
    };

    useEffect(() => {
        mountedRef.current = true;
        // The module pointer may clear after render but before this effect. Retain the exact request
        // that made the initial state pending so it can always settle that state.
        const inheritedRequest = inheritedTestNotificationRef.current ?? testNotificationRequest;
        inheritedTestNotificationRef.current = null;
        if (inheritedRequest && observedTestNotificationRef.current !== inheritedRequest) {
            observedTestNotificationRef.current = inheritedRequest;
            void observeTestNotification(inheritedRequest);
        }
        const inheritedRemoval = inheritedRemovalRef.current ?? removeRegistrationRequest;
        inheritedRemovalRef.current = null;
        if (inheritedRemoval && observedRemovalRef.current !== inheritedRemoval.request) {
            observedRemovalRef.current = inheritedRemoval.request;
            setPendingRemovalId(inheritedRemoval.id);
            void inheritedRemoval.request.then(
                result => {
                    if (!mountedRef.current || observedRemovalRef.current !== inheritedRemoval.request) return;
                    observedRemovalRef.current = null;
                    dispatch(removeById(result.removed));
                    setPendingRemovalId(null);
                },
                () => {
                    if (!mountedRef.current || observedRemovalRef.current !== inheritedRemoval.request) return;
                    observedRemovalRef.current = null;
                    setPendingRemovalId(null);
                }
            );
        }
        void refreshDevices(false);

        // Refresh devices every 60 seconds
        const refresher = setInterval(() => {
            void refreshDevices(false);
        }, 60000);

        // Return a function to clear the interval on unmount
        return () => {
            mountedRef.current = false;
            deviceListStateGeneration += 1;
            clearInterval(refresher);
        };
    }, [dispatch, observeTestNotification, refreshDevices]);

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                <PageTitle>Devices</PageTitle>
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
                                type='button'
                                ref={manageButtonRef}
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
                                onClick={handleRefreshDevices}
                            >
                                Refresh Devices
                            </Menu.Item>
                            <Menu.Item
                                type='button'
                                leftSection={<FiSend aria-hidden='true' focusable='false' />}
                                disabled={testNotificationPending}
                                onClick={handleTestNotification}
                            >
                                Send Test Notification
                            </Menu.Item>
                            <Menu.Item
                                type='button'
                                leftSection={<FiTrash aria-hidden='true' focusable='false' />}
                                onClick={openClearDevicesConfirmation}
                            >
                                Clear notification registrations
                            </Menu.Item>
                        </Menu.Dropdown>
                    </Menu>
                    {testNotificationPending ? (
                        <Text role='status' aria-label='Test notification status' aria-live='polite' fz='sm' c='dimmed' mt='sm'>
                            Sending test notification…
                        </Text>
                    ) : null}
                </Box>
            </Stack>
            <DeviceCredentialsPanel />
            <Stack p={20}>
                <Flex direction='row' justify='flex-start' align='center'>
                    <SectionTitle>Android Devices</SectionTitle>
                    <Popover withArrow>
                        <Popover.Target>
                            <ActionIcon
                                type='button'
                                variant='subtle'
                                ml={8}
                                aria-label='About Android devices'
                            >
                                <AiOutlineInfoCircle aria-hidden='true' focusable='false' />
                            </ActionIcon>
                        </Popover.Target>
                        <Popover.Dropdown>
                            <Text fw={600} mb="xs">Information</Text>
                            <Box>
                                <Text>
                                    This list shows devices registered with your Gator server to receive notifications
                                    and other messages. If your device is missing, choose Refresh Devices from the Manage
                                    menu. If it is still missing, open the Gator client and verify notification permission
                                    and device registration.
                                </Text>
                            </Box>
                        </Popover.Dropdown>
                    </Popover>
                </Flex>
                <Divider orientation='horizontal' />
                {(devices.length === 0) ? (
                    <Flex justify="center" align="center">
                        <section style={{marginTop: 20}}>
                            <Text fz="md">You have no devices registered with the server!</Text>
                        </section>
                    </Flex>
                ) : null}
                {(devices.length > 0) ? (
                    <DevicesTable
                        devices={devices}
                        pendingRemovalId={pendingRemovalId}
                        onRemove={openRemoveRegistrationConfirmation}
                    />
                ) : null}
            </Stack>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={() => confirm(null)}
                onExitTransitionEnd={confirmationFocus.restoreFocus}
                title={requiresConfirmation?.kind === 'removeRegistration'
                    ? (
                        `Remove notification registration for ${requiresConfirmation.device.name} ` +
                        `(${requiresConfirmation.device.id})?`
                    )
                    : undefined}
                body={requiresConfirmation?.kind === 'removeRegistration'
                    ? REMOVE_REGISTRATION_CONFIRMATION
                    : CLEAR_CONFIRMATION}
                acceptText={requiresConfirmation?.kind === 'removeRegistration'
                    ? 'Remove registration'
                    : undefined}
                acceptError={requiresConfirmation?.kind === 'removeRegistration'
                    ? REMOVE_DEVICE_ERROR
                    : CLEAR_DEVICES_ERROR}
                onAccept={requiresConfirmation?.kind === 'removeRegistration'
                    ? removeNotificationRegistration
                    : requiresConfirmation?.kind === 'clearDevices'
                        ? purgeDevices
                        : undefined}
                isOpen={requiresConfirmation !== null}
            />
        </Box>
    );
};

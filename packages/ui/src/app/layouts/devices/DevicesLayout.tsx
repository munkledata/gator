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
import { clear, replaceAll as replaceAllDevices } from '../../slices/DevicesSlice';
import { clearDevices, getDevices, sendTestNotification } from '../../utils/IpcUtils';
import { PageTitle, SectionTitle } from '../../components/PageHeading';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { DeviceCredentialsPanel } from '../../components/DeviceCredentialsPanel';


const CLEAR_CONFIRMATION =
    'Are you sure you want to clear your registered devices?<br /><br />' +
    'Each cleared client must be registered again before it can connect.';
const REFRESH_DEVICES_ERROR = 'Failed to refresh devices. Please try again.';
const CLEAR_DEVICES_ERROR = 'Failed to clear registered devices. Please try again.';
type TestNotificationRequest = ReturnType<typeof sendTestNotification>;

// Keep the physical fan-out owned by the loaded UI module, not one route mount. Navigating away and
// back must not make an unresolved request look safe to repeat.
let testNotificationRequest: TestNotificationRequest | null = null;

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

export const DevicesLayout = (): React.JSX.Element => {
    const [requiresConfirmation, confirm] = useState((): string | null => {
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
    const mountedRef = useRef(true);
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
        confirm('clearDevices');
    };

    const refreshDevices = useCallback(async (showToast = true): Promise<void> => {
        try {
            const result = await getDevices();
            dispatch(replaceAllDevices(result));
            if (showToast) showSuccessToast({ id: 'devices', description: 'Successfully refreshed devices!' });
        } catch {
            if (showToast) {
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
        dispatch(clear());
        showSuccessToast({ id: 'devices', description: `Cleared ${result.removed} registered device(s).` });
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
        void refreshDevices(false);

        // Refresh devices every 60 seconds
        const refresher = setInterval(() => {
            void refreshDevices(false);
        }, 60000);

        // Return a function to clear the interval on unmount
        return () => {
            mountedRef.current = false;
            clearInterval(refresher);
        };
    }, [observeTestNotification, refreshDevices]);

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
                                Clear Devices
                            </Menu.Item>
                        </Menu.Dropdown>
                    </Menu>
                    {testNotificationPending ? (
                        <Text role='status' aria-live='polite' fz='sm' c='dimmed' mt='sm'>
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
                    <DevicesTable devices={devices} />
                ) : null}
            </Stack>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={() => confirm(null)}
                onExitTransitionEnd={confirmationFocus.restoreFocus}
                body={CLEAR_CONFIRMATION}
                acceptError={CLEAR_DEVICES_ERROR}
                onAccept={requiresConfirmation === 'clearDevices' ? purgeDevices : undefined}
                isOpen={requiresConfirmation !== null}
            />
        </Box>
    );
};

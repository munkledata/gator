import React, { useEffect, useRef, useState } from 'react';
import { Box, Stack, Text, Divider, Menu, Button } from '@mantine/core';
import { BsCheckAll, BsChevronDown, FiTrash } from 'app/components/UiIcon';
import { useAppSelector, useAppDispatch } from '../../hooks';
import { markReadLocally, clear as clearAlertItems, NotificationItem } from '../../slices/NotificationsSlice';
import {
    clearAlerts as requestClearAlerts,
    markAlertsAsRead as requestMarkAlertsAsRead
} from '../../actions/NotificationActions';
import { NotificationsTable } from '../../components/tables/NotificationsTable';
import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { PageTitle } from '../../components/PageHeading';
import { useFocusReturn } from '../../hooks/UseFocusReturn';

const CLEAR_CONFIRMATION = 'Clear every alert from this server? This cannot be undone.';
const CLEAR_ERROR = 'The alert clear result could not be confirmed. Review the list before trying again.';
const MARK_READ_ERROR = 'The mark-read result could not be confirmed. Review the list before trying again.';

export const AlertsLayout = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const notifications: Array<NotificationItem> = useAppSelector(state => state.notificationStore.notifications);
    const unreadCount = notifications.filter(e => !e.read).length;
    const confirmationRef = useRef<HTMLElement | null>(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const markReadErrorRef = useRef<HTMLParagraphElement | null>(null);
    const markReadInFlightRef = useRef(false);
    const mountedRef = useRef(true);
    const confirmationFocus = useFocusReturn(manageButtonRef);
    const [manageMenuOpen, setManageMenuOpen] = useState(false);
    const [clearConfirmationOpen, setClearConfirmationOpen] = useState(false);
    const [markReadPending, setMarkReadPending] = useState(false);
    const [markReadError, setMarkReadError] = useState<string | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        if (markReadError) {
            markReadErrorRef.current?.focus({ preventScroll: true });
        }
    }, [markReadError]);

    const openClearConfirmation = (): void => {
        confirmationFocus.captureFocus();
        setManageMenuOpen(false);
        manageButtonRef.current?.focus({ preventScroll: true });
        setClearConfirmationOpen(true);
    };

    const clearAlerts = async (): Promise<void> => {
        await requestClearAlerts();
        dispatch(clearAlertItems());
    };

    const markAllAsRead = async (): Promise<void> => {
        if (markReadInFlightRef.current) return;

        const alertIds = notifications.filter(notification => !notification.read).map(notification => notification.id);
        if (alertIds.length === 0) return;

        markReadInFlightRef.current = true;
        setManageMenuOpen(false);
        manageButtonRef.current?.focus({ preventScroll: true });
        setMarkReadError(null);
        setMarkReadPending(true);

        try {
            await requestMarkAlertsAsRead(alertIds);
            // The server confirmed this exact snapshot. Alerts arriving later remain unread.
            dispatch(markReadLocally(alertIds));
        } catch {
            if (mountedRef.current) {
                setMarkReadError(MARK_READ_ERROR);
            }
        } finally {
            markReadInFlightRef.current = false;
            if (mountedRef.current) {
                setMarkReadPending(false);
            }
        }
    };

    return (
        <Stack p={20}>
            <PageTitle>Notifications / Alerts{unreadCount > 0 ? ` (${unreadCount})` : ''}</PageTitle>
            <Divider orientation='horizontal' />
            <Box
                role='region'
                aria-label='Alerts'
                aria-busy={markReadPending}
                aria-describedby={markReadError ? 'alerts-mark-read-error' : undefined}
                style={{ overflowWrap: 'break-word' }}
            >
                {notifications.length === 0 ? (
                    <Text role='status' c='dimmed' mb='md'>
                        No alerts. The server adds one when the Messages helper stays disconnected, chat.db
                        gets no new messages for a day, Apple deregisters an iMessage address, or Google
                        refuses the push credentials, and again when each problem clears. Alerts are kept
                        in memory, so restarting Gator clears them. Use Logs for other diagnostic details.
                    </Text>
                ) : null}
                {markReadPending ? (
                    <Text role='status' c='dimmed' mb='md'>Marking alerts as read…</Text>
                ) : null}
                {markReadError ? (
                    <Text
                        id='alerts-mark-read-error'
                        ref={markReadErrorRef}
                        role='alert'
                        tabIndex={-1}
                        c='red'
                        mb='md'
                    >
                        {markReadError}
                    </Text>
                ) : null}
                {/* This menu's actions own their next focus target. Disable only Popover's delayed
                    close restoration so it cannot steal focus back from a newly rendered error. */}
                <Menu opened={manageMenuOpen} onChange={setManageMenuOpen} returnFocus={false}>
                    <Menu.Target>
                        <Button
                            ref={manageButtonRef}
                            type='button'
                            variant='default'
                            rightSection={<BsChevronDown aria-hidden={true} focusable='false' />}
                            w='12em'
                            mb={16}
                        >
                            Manage
                        </Button>
                    </Menu.Target>
                    <Menu.Dropdown>
                        <Menu.Item
                            type='button'
                            disabled={notifications.length === 0 || markReadPending}
                            leftSection={<FiTrash aria-hidden={true} focusable='false' />}
                            onClick={openClearConfirmation}
                        >
                            Clear Alerts
                        </Menu.Item>
                        <Menu.Item
                            type='button'
                            disabled={unreadCount === 0 || markReadPending}
                            leftSection={<BsCheckAll aria-hidden={true} focusable='false' />}
                            onClick={() => void markAllAsRead()}
                        >
                            Mark All as Read
                        </Menu.Item>
                    </Menu.Dropdown>
                </Menu>
                <NotificationsTable notifications={notifications} />
            </Box>
            <ConfirmationDialog
                modalRef={confirmationRef}
                onClose={() => setClearConfirmationOpen(false)}
                onExitTransitionEnd={confirmationFocus.restoreFocus}
                body={CLEAR_CONFIRMATION}
                acceptText='Clear Alerts'
                acceptError={CLEAR_ERROR}
                onAccept={clearAlerts}
                isOpen={clearConfirmationOpen}
            />
        </Stack>
    );
};

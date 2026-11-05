import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminDashboardEvents } from '@bluebubbles/admin-contract';
import { ApiError, offEvent, onEvent } from 'lib/apiClient';
import {
    Box,
    ActionIcon,
    Button,
    Divider,
    Flex,
    Loader,
    Menu,
    Popover,
    Stack,
    Text
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
    AiOutlineInfoCircle,
    AiOutlinePlus,
    BiRefresh,
    BsChevronDown,
    FiTrash
} from 'app/components/UiIcon';
import { showErrorToast, showSuccessToast } from 'app/utils/ToastUtils';
import { ConfirmationDialog } from 'app/components/modals/ConfirmationDialog';
import { ScheduledMessageDialog } from 'app/components/modals/ScheduledMessageDialog';
import { ScheduledMessagesTable } from 'app/components/tables/ScheduledMessagesTable';
import { PageTitle, SectionTitle } from 'app/components/PageHeading';
import { PagePagination } from 'app/components/PagePagination';
import { useFocusReturn } from 'app/hooks/UseFocusReturn';
import {
    createScheduledMessage,
    deleteAllScheduledMessages,
    deleteScheduledMessage,
    listScheduledMessages,
    updateScheduledMessage,
    type CreateScheduledMessageInput,
    type ScheduledMessage,
    type UpdateScheduledMessageInput
} from 'app/utils/ScheduledMessagesApi';

const perPage = 25;

const LOAD_ERROR = 'Scheduled messages could not be loaded. Try again.';
const UPDATE_ERROR = 'The scheduled message could not be updated. Try again.';
const DELETE_ERROR =
    'The delete result could not be confirmed. Review the current list before trying again.';
const DELETE_ALL_ERROR =
    'The delete-all result could not be confirmed. Review the current list and try again if needed.';
const DELETE_ALL_CONFIRMATION = 'Are you sure you want to clear/delete all your scheduled messages?';

interface DeleteOwner {
    token: symbol;
    messageId: string;
    focusOrigin: Element | null;
}

const actionError = (error: unknown, checkedPrefix: string, fallback: string): string =>
    error instanceof ApiError ? `${checkedPrefix}${error.message}` : fallback;

export const ScheduledMessagesLayout = (): React.JSX.Element => {
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [messages, setMessages] = useState<ScheduledMessage[]>([]);
    const listStateGenerationRef = useRef(0);
    const manualRefreshFocusGenerationRef = useRef<number | null>(null);
    const loadErrorRef = useRef<HTMLParagraphElement | null>(null);
    const dialogRef = useRef<HTMLElement | null>(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const [dialogOpen, setDialogOpen] = useDisclosure();
    const alertRef = useRef<HTMLElement | null>(null);
    const [requiresConfirmation, confirm] = useState<string | null>(null);
    const [manageMenuOpen, setManageMenuOpen] = useState(false);
    const [currentPage, setCurrentPage] = useState(1);
    const [editingMessage, setEditingMessage] = useState<ScheduledMessage | null>(null);
    const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
    const [pendingDelete, setPendingDelete] = useState<ScheduledMessage | null>(null);
    const deleteConfirmRef = useRef<HTMLElement | null>(null);
    const mountedRef = useRef(true);
    const deleteOwnerRef = useRef<DeleteOwner | null>(null);
    const dialogFocus = useFocusReturn(manageButtonRef);
    const confirmationFocus = useFocusReturn(manageButtonRef);
    const deleteFocus = useFocusReturn(manageButtonRef);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            deleteOwnerRef.current = null;
        };
    }, []);

    const ownsDelete = (owner: DeleteOwner): boolean =>
        mountedRef.current && deleteOwnerRef.current?.token === owner.token;

    const openMessageDialog = (message: ScheduledMessage | null): void => {
        if (deleteOwnerRef.current !== null) return;
        dialogFocus.captureFocus();
        if (document.activeElement?.getAttribute('role') === 'menuitem') {
            setManageMenuOpen(false);
            // The menu item is removed as the dialog opens. Move focus to the
            // persistent trigger so Mantine and our explicit focus return agree.
            manageButtonRef.current?.focus({ preventScroll: true });
        }
        setEditingMessage(message);
        setDialogOpen.open();
    };

    const closeMessageDialog = (): void => {
        setDialogOpen.close();
        setEditingMessage(null);
    };

    const openDeleteAllConfirmation = (): void => {
        if (deleteOwnerRef.current !== null) return;
        confirmationFocus.captureFocus();
        setManageMenuOpen(false);
        manageButtonRef.current?.focus({ preventScroll: true });
        confirm('clearScheduledMessages');
    };

    const closeDeleteAllConfirmation = (): void => {
        confirm(null);
    };

    // One row's Delete asks first, like Delete All and the webhook delete do: a mis-click must not
    // silently drop a message that was meant to go out later.
    const openDeleteConfirmation = (messageId: string): void => {
        if (deleteOwnerRef.current !== null) return;
        const message = messages.find(candidate => candidate.id === messageId);
        if (!message) return;
        deleteFocus.captureFocus();
        setPendingDelete(message);
    };

    const closeDeleteConfirmation = (): void => {
        setPendingDelete(null);
    };

    const commitConfirmedMessages = useCallback((
        next: React.SetStateAction<ScheduledMessage[]>
    ): void => {
        // Any list request that began before this confirmed mutation is now stale.
        listStateGenerationRef.current += 1;
        manualRefreshFocusGenerationRef.current = null;
        setMessages(next);
        setLoadError(null);
        setIsLoading(false);
    }, []);

    const loadMessages = useCallback(async (
        showToast = false,
        focusManualError = false
    ): Promise<boolean> => {
        listStateGenerationRef.current += 1;
        const generation = listStateGenerationRef.current;
        manualRefreshFocusGenerationRef.current = focusManualError ? generation : null;
        if (focusManualError) {
            setManageMenuOpen(false);
            manageButtonRef.current?.focus({ preventScroll: true });
        }
        if (document.activeElement === loadErrorRef.current) {
            // Loading removes the alert. Keep focus on a persistent control when a
            // background update supersedes a manually focused failure.
            manageButtonRef.current?.focus({ preventScroll: true });
        }
        setIsLoading(true);
        setLoadError(null);
        try {
            const listed = await listScheduledMessages();
            if (generation !== listStateGenerationRef.current) return false;
            setMessages(listed);
            if (showToast) {
                showSuccessToast({
                    id: 'scheduledMessages',
                    description: 'Successfully refreshed Scheduled Messages!'
                });
            }
            if (manualRefreshFocusGenerationRef.current === generation) {
                manualRefreshFocusGenerationRef.current = null;
            }
            return true;
        } catch (error) {
            if (generation !== listStateGenerationRef.current) return false;
            const message = actionError(error, 'Could not load scheduled messages: ', LOAD_ERROR);
            setLoadError(message);
            showErrorToast({ description: message });
            return false;
        } finally {
            if (generation === listStateGenerationRef.current) setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (
            loadError &&
            manualRefreshFocusGenerationRef.current === listStateGenerationRef.current
        ) {
            manualRefreshFocusGenerationRef.current = null;
            loadErrorRef.current?.focus({ preventScroll: true });
        }
    }, [loadError]);

    const reconcileMessagesQuietly = useCallback(async (
        isCurrent: () => boolean = () => true
    ): Promise<boolean> => {
        if (!isCurrent()) return false;
        listStateGenerationRef.current += 1;
        manualRefreshFocusGenerationRef.current = null;
        const generation = listStateGenerationRef.current;
        setIsLoading(true);
        try {
            const listed = await listScheduledMessages();
            if (!isCurrent() || generation !== listStateGenerationRef.current) return false;
            setMessages(listed);
            setLoadError(null);
            return true;
        } catch {
            // Retain the last confirmed list and leave the owning action as the sole error surface.
            return false;
        } finally {
            if (isCurrent() && generation === listStateGenerationRef.current) setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadMessages();
        const handleUpdate = () => void loadMessages();
        onEvent(AdminDashboardEvents.scheduledMessageUpdate.name, handleUpdate);
        return () => offEvent(AdminDashboardEvents.scheduledMessageUpdate.name, handleUpdate);
    }, [loadMessages]);

    const sortedMessages = useMemo(
        () => [...messages].sort((left, right) => left.scheduledFor - right.scheduledFor),
        [messages]
    );
    const pagesCount = Math.ceil(sortedMessages.length / perPage);
    const visibleMessages = sortedMessages.slice((currentPage - 1) * perPage, currentPage * perPage);

    useEffect(() => {
        if (pagesCount > 0 && currentPage > pagesCount) setCurrentPage(pagesCount);
    }, [currentPage, pagesCount]);

    const onCreate = async (input: CreateScheduledMessageInput): Promise<void> => {
        try {
            const created = await createScheduledMessage(input);
            commitConfirmedMessages(current => [
                created,
                ...current.filter(message => message.id !== created.id)
            ]);
            showSuccessToast({ description: 'Successfully created Scheduled message!' });
        } catch (error) {
            // A lost/invalid response does not prove that creation failed. Reconcile without a
            // detached toast, then let the dialog present one outcome-neutral error.
            await reconcileMessagesQuietly();
            throw error;
        }
    };

    const onUpdate = async (
        messageId: string,
        patch: UpdateScheduledMessageInput
    ): Promise<void> => {
        try {
            const updated = await updateScheduledMessage(messageId, patch);
            // Do not make the table optimistic: only replace the row after the daemon confirms it.
            commitConfirmedMessages(current => current.map(
                message => message.id === messageId ? updated : message
            ));
            showSuccessToast({ description: 'Successfully updated Scheduled message!' });
        } catch (error) {
            showErrorToast({
                description: actionError(error, 'Could not update scheduled message: ', UPDATE_ERROR)
            });
            // The dialog catches this and stays open with a visible error so the failed save is clear.
            throw error;
        }
    };

    const onDelete = async (messageId: string): Promise<void> => {
        if (!mountedRef.current || deleteOwnerRef.current !== null) return;
        const owner: DeleteOwner = {
            token: Symbol('scheduled message delete'),
            messageId,
            focusOrigin: document.activeElement
        };
        deleteOwnerRef.current = owner;
        setDeletingMessageId(messageId);
        try {
            let deleteFailed = false;
            let deleteError: unknown;
            try {
                await deleteScheduledMessage(messageId);
            } catch (error) {
                deleteFailed = true;
                deleteError = error;
            }
            if (!ownsDelete(owner)) return;
            if (deleteFailed) {
                await reconcileMessagesQuietly(() => ownsDelete(owner));
                if (!ownsDelete(owner)) return;
                showErrorToast({
                    description: actionError(deleteError, 'Could not delete scheduled message: ', DELETE_ERROR)
                });
                return;
            }

            commitConfirmedMessages(current => current.filter(message => message.id !== owner.messageId));
            // The row and its focused Delete button are about to disappear. Move focus to a
            // persistent control only if the disappearing opener/body still owns focus.
            if (document.activeElement === owner.focusOrigin || document.activeElement === document.body) {
                manageButtonRef.current?.focus({ preventScroll: true });
            }
            if (!ownsDelete(owner)) return;
            showSuccessToast({ description: 'Successfully deleted Scheduled message!' });
        } finally {
            if (ownsDelete(owner)) {
                deleteOwnerRef.current = null;
                setDeletingMessageId(null);
            }
        }
    };

    const clearScheduledMessages = async (): Promise<void> => {
        try {
            await deleteAllScheduledMessages();
            commitConfirmedMessages([]);
            showSuccessToast({ description: 'Successfully deleted all Scheduled messages!' });
        } catch (error) {
            // A transport failure can be ambiguous: the daemon may have applied the delete before
            // the response was lost. Reconcile quietly so the dialog remains the one error surface;
            // if that read also fails, retain the last confirmed list rather than claiming empty.
            await reconcileMessagesQuietly();
            throw error;
        }
    };

    const emptyContent = (() => {
        if (isLoading) return <Loader />;
        if (loadError) {
            return (
                <Text ref={loadErrorRef} role="alert" tabIndex={-1} c="red">
                    {loadError}
                </Text>
            );
        }
        if (messages.length === 0) return <Text fz="md">You have not scheduled any messages</Text>;
        return null;
    })();

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                <PageTitle>Scheduled Messages</PageTitle>
                <Divider orientation="horizontal" />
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
                                type="button"
                                variant="default"
                                rightSection={<BsChevronDown aria-hidden="true" focusable="false" />}
                                w="12em"
                                mr={20}
                            >
                                Manage
                            </Button>
                        </Menu.Target>
                        {!dialogOpen && requiresConfirmation === null ? (
                            <Menu.Dropdown>
                                <Menu.Item
                                    type="button"
                                    leftSection={<AiOutlinePlus aria-hidden="true" focusable="false" />}
                                    onClick={() => openMessageDialog(null)}
                                >
                                    Create New
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<BiRefresh aria-hidden="true" focusable="false" />}
                                    onClick={() => void loadMessages(true, true)}
                                >
                                    Refresh List
                                </Menu.Item>
                                <Menu.Divider />
                                <Menu.Item
                                    type="button"
                                    leftSection={<FiTrash aria-hidden="true" focusable="false" />}
                                    onClick={openDeleteAllConfirmation}
                                >
                                    Delete All
                                </Menu.Item>
                            </Menu.Dropdown>
                        ) : null}
                    </Menu>
                </Box>
            </Stack>
            <Stack p={20} aria-busy={deletingMessageId !== null}>
                <Flex direction="row" justify="flex-start" align="center">
                    <SectionTitle>Scheduled Messages ({messages.length})</SectionTitle>
                    <Popover withArrow>
                        <Popover.Target>
                            <ActionIcon
                                type="button"
                                variant="subtle"
                                ml={8}
                                aria-label="About scheduled messages"
                            >
                                <AiOutlineInfoCircle aria-hidden="true" focusable="false" />
                            </ActionIcon>
                        </Popover.Target>
                        <Popover.Dropdown>
                            <Text fw={600} mb="xs">Information</Text>
                            <Text>
                                These are messages scheduled to be sent later. Create one from the
                                Manage menu; schedules created by connected devices also appear here.
                            </Text>
                        </Popover.Dropdown>
                    </Popover>
                </Flex>
                <Divider orientation="horizontal" />
                {deletingMessageId !== null ? (
                    <Text role="status" aria-live="polite">Deleting scheduled message…</Text>
                ) : null}
                {emptyContent ? (
                    <Flex justify="center" align="center" mt={20}>{emptyContent}</Flex>
                ) : null}
                {messages.length > 0 ? (
                    <ScheduledMessagesTable
                        messages={visibleMessages}
                        onEdit={deletingMessageId === null
                            ? message => {
                                openMessageDialog(message);
                            }
                            : undefined}
                        onDelete={deletingMessageId === null ? openDeleteConfirmation : undefined}
                    />
                ) : null}
                {pagesCount > 1 ? (
                    <PagePagination
                        total={pagesCount}
                        value={currentPage}
                        onChange={setCurrentPage}
                    />
                ) : null}
            </Stack>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={closeDeleteAllConfirmation}
                onExitTransitionEnd={confirmationFocus.restoreFocus}
                body={DELETE_ALL_CONFIRMATION}
                acceptError={DELETE_ALL_ERROR}
                onAccept={requiresConfirmation === 'clearScheduledMessages' ? clearScheduledMessages : undefined}
                isOpen={requiresConfirmation !== null}
            />

            <ConfirmationDialog
                modalRef={deleteConfirmRef}
                title="Delete scheduled message?"
                body="Delete this scheduled message? It will not be sent."
                acceptText="Delete"
                acceptError={DELETE_ERROR}
                isOpen={pendingDelete !== null}
                onClose={closeDeleteConfirmation}
                onAccept={pendingDelete ? () => onDelete(pendingDelete.id) : undefined}
                onExitTransitionEnd={deleteFocus.restoreFocus}
            />

            <ScheduledMessageDialog
                modalRef={dialogRef}
                isOpen={dialogOpen}
                editingMessage={editingMessage}
                onCreate={onCreate}
                onUpdate={onUpdate}
                onClose={closeMessageDialog}
                onExitTransitionEnd={dialogFocus.restoreFocus}
            />
        </Box>
    );
};

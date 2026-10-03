import React, { useEffect, useRef, useState } from 'react';
import { Box, Divider, Flex, Stack, Text, Menu, Button, ActionIcon, Checkbox, Popover } from '@mantine/core';
import {
    AiOutlineClear,
    AiOutlineInfoCircle,
    BsBootstrapReboot,
    BsChevronDown,
    BsTerminal,
    FiCopy,
    FiExternalLink,
    GoFileSubmodule,
    VscDebugRestart
} from 'app/components/UiIcon';
import { LogsTable } from '../../components/tables/LogsTable';
import { showErrorToast, showSuccessToast } from '../../utils/ToastUtils';
import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { copyToClipboard } from '../../utils/GenericUtils';
import { useAppSelector, useAppDispatch } from '../../hooks';
import { clear as clearLogs, setDebug, setMessagesAppLogs } from '../../slices/LogsSlice';
import { clearServerLogs, type ClearLogsResult } from '../../actions/LogActions';
import { PageTitle, SectionTitle } from '../../components/PageHeading';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import {
    openLogLocation,
    openAppLocation,
    restartViaTerminal,
    restartServices,
    fullRestart,
    getBinaryPath
} from '../../utils/IpcUtils';

const copyBinaryPath = async () => {
    const path = await getBinaryPath();
    await copyToClipboard(path);
};

const confirmationActions = {
    restartViaTerminal: {
        message:
            'Are you sure you want to restart via terminal?<br /><br />' +
            'This will stop Gator and restart the installed app in a Terminal window with live server output. ' +
            'Your configuration and pairing are preserved. ' +
            'Closing that Terminal session may stop Gator.',
        func: restartViaTerminal
    },
    restartServices: {
        message:
            'Are you sure you want to restart services?<br /><br />' +
            'This will restart supported services such as the HTTP service, ' +
            'proxy services, and background workers.',
        func: restartServices
    },
    fullRestart: {
        message:
            'Are you sure you want to perform a full restart?<br /><br />' +
            'This will close and re-open the Gator Server',
        func: fullRestart
    }
};
type ConfirmationAction = keyof typeof confirmationActions;

const RESTART_RESULT_ERROR = 'Restart was not confirmed. If Gator reported an error, review it before trying again.';

export const LogsLayout = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const desktopBridgeAvailable = isAdminRouteBridgeAvailable();
    const [requiresConfirmation, confirm] = useState((): ConfirmationAction | null => {
        return null;
    });
    const [actionError, setActionError] = useState<string | null>(null);
    const [restartAttemptBlocked, setRestartAttemptBlocked] = useState(false);
    const alertRef = useRef(null);
    const actionErrorRef = useRef<HTMLParagraphElement | null>(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const debugButtonRef = useRef<HTMLButtonElement | null>(null);
    const confirmationFallbackRef = useRef<HTMLButtonElement | null>(null);
    const confirmationFocus = useFocusReturn(confirmationFallbackRef);
    const [manageMenuOpen, setManageMenuOpen] = useState(false);
    const [debugMenuOpen, setDebugMenuOpen] = useState(false);
    let logs = useAppSelector(state => state.logStore.logs);
    const showDebug = useAppSelector(state => state.logStore.debug);
    const showMessagesAppLogs = useAppSelector(state => state.logStore.messagesAppLogs);

    useEffect(() => {
        if (actionError) actionErrorRef.current?.focus({ preventScroll: true });
    }, [actionError]);

    if (!desktopBridgeAvailable) {
        return (
            <Box p={12} style={{ borderRadius: 10 }}>
                <Stack p={20}>
                    <PageTitle>Logs &amp; Debugging</PageTitle>
                    <Divider orientation="horizontal" />
                    <Text>
                        Live logs and debugging actions are available only in the Gator desktop app on the server Mac.
                        Remote browsers and clients cannot view or export server logs. Open Gator on the Mac to inspect,
                        copy, or clear retained logs.
                    </Text>
                </Stack>
            </Box>
        );
    }

    // If we don't want to show debug logs, filter them out
    if (!showDebug) {
        logs = logs.filter(e => e.type !== 'debug');
    }

    // If we don't want to show messages app logs, filter them out
    if (!showMessagesAppLogs) {
        logs = logs.filter(e => !e.message.startsWith('[Messages] [std'));
    }

    const toggleDebugMode = (e: React.ChangeEvent<HTMLInputElement>) => {
        dispatch(setDebug(e.target.checked));
    };

    const toggleMessagesAppLogs = (e: React.ChangeEvent<HTMLInputElement>) => {
        dispatch(setMessagesAppLogs(e.target.checked));
    };

    const clearRetainedLogs = async (): Promise<void> => {
        const result: ClearLogsResult = await clearServerLogs();
        if (result.memoryCleared) dispatch(clearLogs());

        if (result.complete && result.memoryCleared && result.diskCleared) {
            showSuccessToast({
                id: 'logs',
                description:
                    `Cleared ${result.memoryEntriesRemoved} in-memory log entr${result.memoryEntriesRemoved === 1 ? 'y' : 'ies'} ` +
                    `and ${result.diskFilesRemoved} retained disk file${result.diskFilesRemoved === 1 ? '' : 's'} ` +
                    `(${result.diskBytesRemoved} bytes).`
            });
            return;
        }

        const memoryStatus = result.memoryCleared
            ? `memory cleared (${result.memoryEntriesRemoved} entr${result.memoryEntriesRemoved === 1 ? 'y' : 'ies'} removed)`
            : 'memory logs were not cleared';
        const diskStatus = result.diskCleared
            ? `disk cleared (${result.diskFilesRemoved} file${result.diskFilesRemoved === 1 ? '' : 's'} and ${result.diskBytesRemoved} bytes removed)`
            : `disk cleanup incomplete (${result.diskFilesRemoved} file${result.diskFilesRemoved === 1 ? '' : 's'} and ${result.diskBytesRemoved} bytes removed)`;
        showErrorToast({
            id: 'logs',
            description: `Logs were only partially cleared: ${memoryStatus}; ${diskStatus}.`
        });
    };

    const runAction = async (action: () => unknown | Promise<unknown>): Promise<void> => {
        setManageMenuOpen(false);
        manageButtonRef.current?.focus({ preventScroll: true });
        setActionError(null);
        try {
            await action();
        } catch {
            setActionError('Unable to complete the requested log action. Please try again.');
        }
    };

    const runConfirmedAction = async (): Promise<void> => {
        if (requiresConfirmation === null) return;

        setActionError(null);
        const action = confirmationActions[requiresConfirmation];
        try {
            await action.func();
        } catch (error) {
            // A relaunch can replace this renderer before it acknowledges. Do not offer another
            // attempt in the same dialog after an ambiguous rejection; require closing/reviewing.
            setRestartAttemptBlocked(true);
            throw error;
        }
    };

    const closeConfirmation = (): void => {
        setRestartAttemptBlocked(false);
        confirm(null);
    };

    const openConfirmation = (action: ConfirmationAction, source: 'manage' | 'debug'): void => {
        setRestartAttemptBlocked(false);
        const triggerRef = source === 'manage' ? manageButtonRef : debugButtonRef;
        confirmationFallbackRef.current = triggerRef.current;
        confirmationFocus.captureFocus();

        // Menu items become unavailable as the dialog opens. Move focus to the
        // persistent menu button so cancellation has a reliable return target.
        if (source === 'manage') setManageMenuOpen(false);
        else setDebugMenuOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        confirm(action);
    };

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Flex style={{ flexDirection: 'column' }}>
                <Stack p={20}>
                    <Flex style={{ flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center' }}>
                        <PageTitle>Logs &amp; Debugging</PageTitle>
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon type="button" variant="subtle" ml={8} aria-label="About log controls">
                                    <AiOutlineInfoCircle aria-hidden="true" focusable="false" />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        This page will allow you to perform debugging actions on your Gator server. As
                                        many of you know, software is not perfect, and there will always be edge cases
                                        depending on the environment. These controls allow us to get the information
                                        needed, or take the required actions to solve an issue. It also allows you to
                                        "see" into what the server is doing in the background.
                                    </Text>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                    </Flex>
                    <Divider orientation="horizontal" />
                    <Flex style={{ flexDirection: 'row', justifyContent: 'flex-start' }}>
                        <Menu
                            opened={manageMenuOpen}
                            onChange={setManageMenuOpen}
                            returnFocus={false}
                            withInitialFocusPlaceholder={false}
                        >
                            <Menu.Target>
                                <Button
                                    type="button"
                                    ref={manageButtonRef}
                                    variant="default"
                                    rightSection={<BsChevronDown aria-hidden="true" focusable="false" />}
                                    w="12em"
                                    mr={20}
                                >
                                    Manage
                                </Button>
                            </Menu.Target>
                            <Menu.Dropdown>
                                <Menu.Item
                                    type="button"
                                    leftSection={<VscDebugRestart aria-hidden="true" focusable="false" />}
                                    onClick={() => openConfirmation('restartServices', 'manage')}
                                >
                                    Restart Services
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<BsBootstrapReboot aria-hidden="true" focusable="false" />}
                                    onClick={() => openConfirmation('fullRestart', 'manage')}
                                >
                                    Full Restart
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<FiExternalLink aria-hidden="true" focusable="false" />}
                                    onClick={() => void runAction(openLogLocation)}
                                >
                                    Open Log Location
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<GoFileSubmodule aria-hidden="true" focusable="false" />}
                                    onClick={() => void runAction(openAppLocation)}
                                >
                                    Open App Location
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<FiCopy aria-hidden="true" focusable="false" />}
                                    onClick={() => void runAction(copyBinaryPath)}
                                >
                                    Copy Binary Path
                                </Menu.Item>
                                <Menu.Item
                                    type="button"
                                    leftSection={<AiOutlineClear aria-hidden="true" focusable="false" />}
                                    onClick={() => void runAction(clearRetainedLogs)}
                                >
                                    Clear Logs
                                </Menu.Item>
                            </Menu.Dropdown>
                        </Menu>
                        <Menu
                            opened={debugMenuOpen}
                            onChange={setDebugMenuOpen}
                            returnFocus={requiresConfirmation === null}
                            withInitialFocusPlaceholder={false}
                        >
                            <Menu.Target>
                                <Button
                                    type="button"
                                    ref={debugButtonRef}
                                    variant="default"
                                    rightSection={<BsChevronDown aria-hidden="true" focusable="false" />}
                                    w="12em"
                                    mr={20}
                                >
                                    Debug Actions
                                </Button>
                            </Menu.Target>
                            <Menu.Dropdown>
                                <Menu.Item
                                    type="button"
                                    leftSection={<BsTerminal aria-hidden="true" focusable="false" />}
                                    onClick={() => openConfirmation('restartViaTerminal', 'debug')}
                                >
                                    Restart via Terminal
                                </Menu.Item>
                            </Menu.Dropdown>
                        </Menu>
                    </Flex>
                    {actionError ? (
                        <Text ref={actionErrorRef} role="alert" tabIndex={-1} c="red" fz="sm">
                            {actionError}
                        </Text>
                    ) : null}
                </Stack>
                <Stack p={20}>
                    <SectionTitle>Debug Logs</SectionTitle>
                    <Divider orientation="horizontal" />
                    <Box style={{ flex: 1 }} />
                    <Flex style={{ flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center' }}>
                        <Checkbox onChange={toggleDebugMode} checked={showDebug} label="Show Debug Logs" />
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon type="button" variant="subtle" ml={8} aria-label="About debug logs">
                                    <AiOutlineInfoCircle aria-hidden="true" focusable="false" />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        Enabling this option displays DEBUG-level entries when available. When it is
                                        disabled, the dashboard retains and displays INFO-level and higher entries
                                        (INFO, WARN, ERROR, and FATAL), while omitting DEBUG entries.
                                    </Text>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                        <Box ml={20} />
                        <Checkbox
                            onChange={toggleMessagesAppLogs}
                            checked={showMessagesAppLogs}
                            label="Show Messages App Logs"
                        />
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon type="button" variant="subtle" ml={8} aria-label="About Messages app logs">
                                    <AiOutlineInfoCircle aria-hidden="true" focusable="false" />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        Enabling this option will show logs coming from the Messages app. This is
                                        disabled by default, as it can be quite verbose.
                                    </Text>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                    </Flex>
                    <Box style={{ flex: 1 }} />
                    <LogsTable logs={logs} />
                </Stack>
            </Flex>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={closeConfirmation}
                onExitTransitionEnd={confirmationFocus.restoreFocus}
                body={requiresConfirmation === null ? undefined : confirmationActions[requiresConfirmation].message}
                declineText={restartAttemptBlocked ? null : undefined}
                acceptText={restartAttemptBlocked ? 'Close' : 'Yes'}
                acceptError={RESTART_RESULT_ERROR}
                onAccept={restartAttemptBlocked ? undefined : runConfirmedAction}
                isOpen={requiresConfirmation !== null}
            />
        </Box>
    );
};

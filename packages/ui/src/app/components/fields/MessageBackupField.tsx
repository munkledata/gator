import React, { useCallback, useEffect, useId, useReducer, useRef, useState } from 'react';
import { Box, Text, TextInput, Switch, Button, Group, NativeSelect, Radio, Progress } from '@mantine/core';
import {
    AdminDashboardEvents,
    parseMessageBackupStatusEvent,
    type MessageBackupRun,
    type MessageBackupStatusEvent,
    type MessageBackupStatusResult
} from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { ApiError, invoke, onEvent, offEvent } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { configItem, type ConfigKey, type ConfigValueMap } from '../../configContract';

type BackupActivity =
    | { kind: 'idle' }
    | { kind: 'testing' }
    | { kind: 'starting'; token: number }
    | {
          kind: 'running';
          runId: string | null;
          phase: string;
          copied?: number;
          total?: number;
      }
    | { kind: 'terminal'; runId: string; outcome: 'success' | 'failed' };

type ActionKind = 'run' | 'test';

type MessageBackupUiState = {
    activity: BackupActivity;
    actionView: null | { token: number; kind: ActionKind; wait: 'visible' | 'uncertain' };
    statusView: { wait: 'visible' | 'ready'; message: string | null; hasSnapshot: boolean };
    runs: MessageBackupRun[];
};

type MessageBackupUiAction =
    | { type: 'action-start'; token: number; kind: ActionKind }
    | { type: 'action-timeout'; token: number }
    | { type: 'action-settle'; token: number }
    | { type: 'status-timeout'; message: string }
    | { type: 'status-error'; message: string }
    | { type: 'status-snapshot'; activity: BackupActivity; runs: MessageBackupRun[] }
    | { type: 'activity'; activity: BackupActivity };

type ActionLease = {
    token: number;
    visibleTimer: ReturnType<typeof setTimeout> | null;
    visibleExpired: boolean;
};

type StatusLease = {
    token: number;
    truthRevisionAtStart: number;
    visibleTimer: ReturnType<typeof setTimeout> | null;
};

const INITIAL_UI_STATE: MessageBackupUiState = {
    activity: { kind: 'idle' },
    actionView: null,
    statusView: { wait: 'visible', message: null, hasSnapshot: false },
    runs: []
};

const messageBackupUiReducer = (state: MessageBackupUiState, action: MessageBackupUiAction): MessageBackupUiState => {
    switch (action.type) {
        case 'action-start':
            return { ...state, actionView: { token: action.token, kind: action.kind, wait: 'visible' } };
        case 'action-timeout':
            return state.actionView?.token === action.token
                ? { ...state, actionView: { ...state.actionView, wait: 'uncertain' } }
                : state;
        case 'action-settle':
            return state.actionView?.token === action.token ? { ...state, actionView: null } : state;
        case 'status-timeout':
        case 'status-error':
            return {
                ...state,
                statusView: { ...state.statusView, wait: 'ready', message: action.message }
            };
        case 'status-snapshot':
            return {
                ...state,
                activity: action.activity,
                runs: action.runs,
                statusView: { wait: 'ready', message: null, hasSnapshot: true }
            };
        case 'activity':
            return { ...state, activity: action.activity };
    }
};

const STATUS_POLL_INTERVAL_MS = 5000;
const STATUS_REQUEST_TIMEOUT_MS = 4000;
const ACTION_REQUEST_TIMEOUT_MS = 4000;
// Worded to be true for every failure, including a cancelled confirmation dialog.
const TEST_CONNECTION_ERROR = 'The destination test did not succeed. Check the destination settings and try again.';
const START_BACKUP_ERROR = 'Could not start the backup. Check the destination settings and try again.';
const PICK_FOLDER_ERROR = 'Could not use the selected folder. Choose an absolute folder path and try again.';
const RETAIN_ERROR = 'Enter a whole number of 1 or more. The saved value was kept.';
// A run can also fail on the Mac side, for example when Gator has lost Full Disk Access.
const LAST_BACKUP_ERROR =
    'Last backup failed. Check the destination settings and that Gator has Full Disk Access, then try again.';
const STATUS_PENDING_ERROR = 'Unable to load backup status. Gator will try again when the current request finishes…';
const STATUS_RETRY_ERROR = 'Unable to load backup status. Retrying automatically…';
// The 4 s clock starts on click, so a confirmation dialog may still be open when this shows.
const ACTION_PENDING_NOTICE =
    'Still waiting for this request. If Gator asked you to confirm it, answer that dialog. ' +
    'Test connection and Back up now stay unavailable until the request finishes.';
const CONFIG_SAVE_PROGRESS =
    'Finish editing and wait for the Message Backup settings to save before testing the destination or starting a backup.';
const CONFIG_SAVE_CONFIRMED =
    'A non-secret Message Backup setting was saved. This does not confirm the stored SMB password, destination reachability, or that a backup ran.';
const CONFIG_SAVE_ERROR =
    'A Message Backup setting change could not be confirmed. Non-secret fields returned to the last confirmed dashboard state; the dashboard never reads stored SMB passwords back. The server may already have saved the change. Reload or re-save the settings before testing the destination or starting a backup.';
const MESSAGE_BACKUP_CONFIG_KEYS = [
    'messageBackupEnabled',
    'messageBackupDestinationType',
    'messageBackupFolderPath',
    'messageBackupSmbUrl',
    'messageBackupSmbUsername',
    'messageBackupSmbPassword',
    'messageBackupInterval',
    'messageBackupRetainSnapshots'
] as const satisfies readonly ConfigKey[];
const MESSAGE_BACKUP_PASSWORD_KEY = 'messageBackupSmbPassword' as const satisfies ConfigKey;
const runIdOf = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

const activityFromStatus = (result: MessageBackupStatusResult, current: BackupActivity): BackupActivity => {
    if (result.running) {
        const reportedRunId = runIdOf(result.runId);
        const runId = reportedRunId ?? (current.kind === 'running' ? current.runId : null);
        if (current.kind === 'running' && current.runId === runId) return current;
        return { kind: 'running', runId, phase: 'working' };
    }
    if (result.testing) return current.kind === 'testing' ? current : { kind: 'testing' };
    if (current.kind === 'idle') return current;
    return { kind: 'idle' };
};

const socketTransition = (
    current: BackupActivity,
    data: MessageBackupStatusEvent
): { activity: BackupActivity; terminal: boolean } | null => {
    const runId = runIdOf(data.runId);
    if (data.state === 'running') {
        // A missing ID may refine only an unidentified run already established by status.
        if (runId === null && !(current.kind === 'running' && current.runId === null)) return null;
        if (runId !== null && current.kind === 'running' && current.runId !== null && current.runId !== runId)
            return null;
        return {
            terminal: false,
            activity: {
                kind: 'running',
                runId,
                phase: data.phase,
                ...(typeof data.copied === 'number' ? { copied: data.copied } : {}),
                ...(typeof data.total === 'number' ? { total: data.total } : {})
            }
        };
    }
    // Terminal ownership is strict: no ID, no active run, or a different ID is ignored.
    if (runId === null || current.kind !== 'running' || current.runId !== runId) return null;
    return {
        terminal: true,
        activity: { kind: 'terminal', runId, outcome: data.state }
    };
};

/**
 * True while the field still shows this click's own 'starting' state. Any socket event or status read
 * that the field applies replaces it, except an idle status read, which keeps it (see commitStatusSnapshot)
 * but may still refresh the run history.
 */
const startingOwnedBy = (current: BackupActivity, lease: ActionLease | null): boolean =>
    lease !== null && current.kind === 'starting' && current.token === lease.token;

const fmtBytes = (n?: number): string => {
    if (!n) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let v = n;
    let u = 0;
    while (v >= 1024 && u < units.length - 1) {
        v /= 1024;
        u++;
    }
    return `${v.toFixed(v >= 10 || u === 0 ? 0 : 1)} ${units[u]}`;
};

/**
 * Message Backup — periodic archive of the Messages database (dated snapshots),
 * readable per-conversation JSON exports, and incremental attachment copies, to a
 * local folder or a Windows (SMB) network share the server connects to itself.
 * The bbd `message-backup` service does the work; this persists its config and shows
 * live run status via the `message-backup-status` socket event.
 */
export const MessageBackupField = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = useAppSelector(s => s.config.messageBackupEnabled) ?? false;
    const destType: string = useAppSelector(s => s.config.messageBackupDestinationType) ?? 'folder';
    const folderPath: string = useAppSelector(s => s.config.messageBackupFolderPath) ?? '';
    const smbUrl: string = useAppSelector(s => s.config.messageBackupSmbUrl) ?? '';
    const smbUsername: string = useAppSelector(s => s.config.messageBackupSmbUsername) ?? '';
    const interval: string = useAppSelector(s => s.config.messageBackupInterval) ?? 'daily';
    const retain: number = useAppSelector(s => s.config.messageBackupRetainSnapshots) ?? 7;
    const configMutations = useAppSelector(s => s.configMutations);
    const configSavePending = MESSAGE_BACKUP_CONFIG_KEYS.some(key => configMutations[key]?.status === 'pending');
    // Each control is disabled while its own setting saves.
    const saving = (key: ConfigKey): boolean => configMutations[key]?.status === 'pending';
    const rememberFocus = useSaveFocusReturn(configSavePending);
    const configSaveFailed =
        !configSavePending && MESSAGE_BACKUP_CONFIG_KEYS.some(key => configMutations[key]?.status === 'failed');
    const configSaveConfirmed =
        !configSavePending &&
        !configSaveFailed &&
        MESSAGE_BACKUP_CONFIG_KEYS.some(
            key => key !== MESSAGE_BACKUP_PASSWORD_KEY && configMutations[key]?.status === 'confirmed'
        );

    const [folderInput, setFolderInput] = useState(folderPath);
    const [url, setUrl] = useState(smbUrl);
    const [user, setUser] = useState(smbUsername);
    const [password, setPassword] = useState('');
    const [retainInput, setRetainInput] = useState(String(retain));
    const [retainError, setRetainError] = useState('');
    const [uiState, dispatchUi] = useReducer(messageBackupUiReducer, INITIAL_UI_STATE);
    const mounted = useRef(false);
    const nextLeaseToken = useRef(0);
    const truthRevision = useRef(0);
    const activity = useRef<BackupActivity>(INITIAL_UI_STATE.activity);
    const actionLease = useRef<ActionLease | null>(null);
    const statusLease = useRef<StatusLease | null>(null);
    const statusRefreshQueued = useRef(false);
    const statusRegionRef = useRef<HTMLDivElement | null>(null);
    const folderPickerInFlight = useRef(false);
    const configSaveAdmittedRef = useRef(false);
    const enabledHelpId = useId();
    const passwordHelpId = useId();

    const actionVisible = uiState.actionView?.wait === 'visible';
    const starting = actionVisible && uiState.actionView?.kind === 'run';
    const testing = actionVisible && uiState.actionView?.kind === 'test';
    const isRunning = uiState.activity.kind === 'running';
    const isTesting = testing || uiState.activity.kind === 'testing';
    const controlsBusy = uiState.actionView !== null || isRunning || uiState.activity.kind === 'testing';
    const hasUnsavedConfigDraft =
        (destType === 'folder' && folderInput !== folderPath) ||
        (destType === 'smb' && (url !== smbUrl || user !== smbUsername || password.length > 0)) ||
        retainInput !== String(retain);
    const configSaveInProgress = configSavePending || hasUnsavedConfigDraft;
    const configBlocksActions = configSaveInProgress || configSaveFailed;
    // aria-busy means this region is not ready to announce updates. A confirmed long-running
    // backup/test remains live and announceable; only visible request waits make it busy.
    const statusBusy = uiState.statusView.wait === 'visible' || actionVisible;
    const visibleNotice = uiState.actionView?.wait === 'uncertain' ? ACTION_PENDING_NOTICE : uiState.statusView.message;
    const lastRun = uiState.runs.find(run => run.status !== 'running') ?? null;
    const runningActivity = uiState.activity.kind === 'running' ? uiState.activity : null;
    const attachmentProgress =
        runningActivity?.phase === 'attachments' &&
        typeof runningActivity.copied === 'number' &&
        Number.isFinite(runningActivity.copied) &&
        typeof runningActivity.total === 'number' &&
        Number.isFinite(runningActivity.total) &&
        runningActivity.total > 0
            ? Math.max(0, Math.min(100, Math.round((runningActivity.copied / runningActivity.total) * 100)))
            : null;

    useEffect(() => {
        setFolderInput(folderPath);
    }, [folderPath]);
    useEffect(() => {
        setUrl(smbUrl);
    }, [smbUrl]);
    useEffect(() => {
        setUser(smbUsername);
    }, [smbUsername]);
    useEffect(() => {
        setRetainInput(String(retain));
    }, [retain]);

    const commitActivity = useCallback((nextActivity: BackupActivity): void => {
        truthRevision.current += 1;
        activity.current = nextActivity;
        dispatchUi({ type: 'activity', activity: nextActivity });
    }, []);

    const applySocketEvent = useCallback(
        (data: MessageBackupStatusEvent): boolean => {
            const transition = socketTransition(activity.current, data);
            if (!transition) return false;
            commitActivity(transition.activity);
            return transition.terminal;
        },
        [commitActivity]
    );

    const commitStatusSnapshot = useCallback((result: MessageBackupStatusResult): void => {
        const currentActivity = activity.current;
        let nextActivity = activityFromStatus(result, currentActivity);
        if (!result.running && !result.testing && startingOwnedBy(currentActivity, actionLease.current)) {
            // An idle snapshot cannot decide an admitted request that has not answered yet.
            nextActivity = currentActivity;
        }

        if (nextActivity !== currentActivity) {
            truthRevision.current += 1;
            activity.current = nextActivity;
        }
        dispatchUi({ type: 'status-snapshot', activity: nextActivity, runs: result.runs });
    }, []);

    const refreshStatus = useCallback(async (): Promise<void> => {
        if (!mounted.current) return;
        if (statusLease.current !== null) {
            statusRefreshQueued.current = true;
            return;
        }

        do {
            statusRefreshQueued.current = false;
            const lease: StatusLease = {
                token: ++nextLeaseToken.current,
                truthRevisionAtStart: truthRevision.current,
                visibleTimer: null
            };
            statusLease.current = lease;
            lease.visibleTimer = setTimeout(() => {
                if (!mounted.current || statusLease.current?.token !== lease.token) return;
                dispatchUi({ type: 'status-timeout', message: STATUS_PENDING_ERROR });
            }, STATUS_REQUEST_TIMEOUT_MS);

            try {
                const result = await adminContractClient.getMessageBackupStatus();
                if (!mounted.current || statusLease.current?.token !== lease.token) return;
                if (truthRevision.current !== lease.truthRevisionAtStart) {
                    // This snapshot began before newer action/socket truth. Apply none of it —
                    // including history — and admit exactly one fresh read after this lease ends.
                    statusRefreshQueued.current = true;
                } else {
                    commitStatusSnapshot(result);
                }
            } catch {
                if (!mounted.current || statusLease.current?.token !== lease.token) return;
                if (truthRevision.current !== lease.truthRevisionAtStart) {
                    statusRefreshQueued.current = true;
                } else {
                    dispatchUi({ type: 'status-error', message: STATUS_RETRY_ERROR });
                }
            } finally {
                if (lease.visibleTimer !== null) {
                    clearTimeout(lease.visibleTimer);
                    lease.visibleTimer = null;
                }
                if (statusLease.current?.token === lease.token) statusLease.current = null;
            }
        } while (mounted.current && statusRefreshQueued.current);
    }, [commitStatusSnapshot]);

    useEffect(() => {
        mounted.current = true;
        void refreshStatus();
        const poller = window.setInterval(() => void refreshStatus(), STATUS_POLL_INTERVAL_MS);
        const onStatus = (raw: unknown): void => {
            if (!mounted.current) return;
            const data = parseMessageBackupStatusEvent(raw);
            if (data === null) return;
            // bbd sends each event to its primary, TLS and tunnel Socket.IO servers. This page holds one
            // connection to one of them, which delivers the events in the order bbd sent them, and bbd
            // runs one backup at a time, so the newest event always describes the newest run. Apply each
            // event as it comes, even while 'Back up now' still waits for its reply: that reply comes
            // back another way (the shell bridge) and often arrives later.
            if (applySocketEvent(data)) void refreshStatus();
        };
        onEvent(AdminDashboardEvents.messageBackupStatus.name, onStatus);
        return () => {
            mounted.current = false;
            window.clearInterval(poller);
            offEvent(AdminDashboardEvents.messageBackupStatus.name, onStatus);
            statusRefreshQueued.current = false;

            const admittedStatus = statusLease.current;
            statusLease.current = null;
            if (admittedStatus?.visibleTimer !== null && admittedStatus?.visibleTimer !== undefined) {
                clearTimeout(admittedStatus.visibleTimer);
                admittedStatus.visibleTimer = null;
            }

            const admittedAction = actionLease.current;
            actionLease.current = null;
            if (admittedAction?.visibleTimer !== null && admittedAction?.visibleTimer !== undefined) {
                clearTimeout(admittedAction.visibleTimer);
                admittedAction.visibleTimer = null;
            }
        };
    }, [applySocketEvent, refreshStatus]);

    const save = <K extends ConfigKey>(name: K, value: ConfigValueMap[K]): void => {
        rememberFocus();
        configSaveAdmittedRef.current = true;
        try {
            dispatch(setConfig(configItem(name, value)));
        } finally {
            // The persistence listener publishes `pending` from this action. Keep a physical
            // same-turn fence until React can render that state before admitting a backup action.
            queueMicrotask(() => {
                configSaveAdmittedRef.current = false;
            });
        }
    };

    const pickFolder = async (): Promise<void> => {
        // One folder picker at a time: extra Browse clicks are ignored until the current one finishes.
        if (folderPickerInFlight.current) return;
        folderPickerInFlight.current = true;
        try {
            const path = await invoke('pick-folder');
            if (!mounted.current || path === null) return;
            save('messageBackupFolderPath', path);
        } catch {
            if (!mounted.current) return;
            showErrorToast({
                id: 'msg-backup-folder',
                duration: 8000,
                description: PICK_FOLDER_ERROR
            });
        } finally {
            folderPickerInFlight.current = false;
        }
    };

    const beginAction = (kind: ActionKind): ActionLease | null => {
        // The lease is the synchronous physical boundary; reducer state is presentation only.
        if (
            !mounted.current ||
            actionLease.current !== null ||
            controlsBusy ||
            configSaveAdmittedRef.current ||
            configBlocksActions
        )
            return null;
        const token = ++nextLeaseToken.current;
        const lease: ActionLease = { token, visibleTimer: null, visibleExpired: false };
        actionLease.current = lease;
        statusRegionRef.current?.focus({ preventScroll: true });
        dispatchUi({ type: 'action-start', token: lease.token, kind });
        if (kind === 'run') {
            // 'starting' belongs to this click's token. Committing it advances the truth revision, so a
            // status read sent before the click is thrown away instead of overwriting it.
            commitActivity({ kind: 'starting', token });
        }
        lease.visibleTimer = setTimeout(() => {
            if (!mounted.current || actionLease.current?.token !== lease.token) return;
            lease.visibleExpired = true;
            lease.visibleTimer = null;
            dispatchUi({ type: 'action-timeout', token: lease.token });
            void refreshStatus();
        }, ACTION_REQUEST_TIMEOUT_MS);
        return lease;
    };

    const finishAction = (lease: ActionLease): void => {
        if (lease.visibleTimer !== null) {
            clearTimeout(lease.visibleTimer);
            lease.visibleTimer = null;
        }
        if (actionLease.current?.token !== lease.token) return;
        actionLease.current = null;
        if (!mounted.current) return;
        dispatchUi({ type: 'action-settle', token: lease.token });
        void refreshStatus();
    };

    const testConnection = async (): Promise<void> => {
        const lease = beginAction('test');
        if (!lease) return;
        // The result is shown even after the 4 s notice: nothing else shows it, and the time
        // may have gone into the confirmation dialog or a slow SMB mount.
        try {
            const result = await adminContractClient.testMessageBackupConnection();
            if (!mounted.current || actionLease.current?.token !== lease.token) return;
            showSuccessToast({
                id: 'msg-backup',
                duration: 5000,
                description: `Destination is writable (${result.root})`
            });
        } catch (error) {
            if (!mounted.current || actionLease.current?.token !== lease.token) return;
            // Our own fixed sentence for the one reviewed error type; server text is never shown.
            const notConfigured =
                error instanceof ApiError && error.type === 'message_backup_destination_not_configured';
            showErrorToast({
                id: 'msg-backup',
                duration: 8000,
                description: notConfigured
                    ? destType === 'smb'
                        ? 'No SMB share address is configured.'
                        : 'No backup folder is configured.'
                    : TEST_CONNECTION_ERROR
            });
        } finally {
            finishAction(lease);
        }
    };

    const backupNow = async (): Promise<void> => {
        const lease = beginAction('run');
        if (!lease) return;
        try {
            const result = await adminContractClient.runMessageBackupNow();
            if (!mounted.current || actionLease.current?.token !== lease.token) return;

            // Once a socket event or a status read has replaced this click's 'starting' state, the reply
            // no longer changes the shown state: it travels separately and may be older than what they
            // showed, and the status read that follows every reply (see finishAction) settles the field.
            const replyIsNewest = startingOwnedBy(activity.current, lease);
            // A reply that comes before the 4 s notice gets its toast; a later one gets none.
            const timely = !lease.visibleExpired;
            if (result.busy === 'connection-test') {
                if (replyIsNewest) commitActivity({ kind: 'testing' });
                if (timely) {
                    showErrorToast({
                        id: 'msg-backup',
                        duration: 5000,
                        description: 'A connection test is already running'
                    });
                }
            } else if (result.alreadyRunning || result.busy === 'backup') {
                if (replyIsNewest) commitActivity({ kind: 'running', runId: runIdOf(result.runId), phase: 'working' });
                if (timely) {
                    showErrorToast({
                        id: 'msg-backup',
                        duration: 5000,
                        description: 'A backup is already running'
                    });
                }
            } else if (result.started) {
                if (replyIsNewest) commitActivity({ kind: 'running', runId: runIdOf(result.runId), phase: 'mounting' });
                if (timely) {
                    showSuccessToast({ id: 'msg-backup', duration: 4000, description: 'Backup started' });
                }
            } else {
                if (replyIsNewest) commitActivity({ kind: 'idle' });
                if (timely) {
                    showErrorToast({ id: 'msg-backup', duration: 6000, description: 'The backup did not start' });
                }
            }
        } catch {
            if (!mounted.current || actionLease.current?.token !== lease.token) return;
            // A failure is still reported, even late, unless a socket event or a status read already
            // showed what happened (for example, the run's progress).
            if (startingOwnedBy(activity.current, lease)) {
                commitActivity({ kind: 'idle' });
                showErrorToast({
                    id: 'msg-backup',
                    duration: 6000,
                    description: START_BACKUP_ERROR
                });
            }
        } finally {
            finishAction(lease);
        }
    };

    return (
        <Box>
            <Switch
                checked={enabled}
                disabled={saving('messageBackupEnabled')}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('messageBackupEnabled', e.target.checked)}
                label="Automatically back up messages and attachments"
                aria-describedby={enabledHelpId}
            />
            <Text id={enabledHelpId} fz="xs" c="dimmed" mt={4}>
                Each run saves a dated copy of the Messages database, a readable JSON file per conversation, and any new
                attachments — to a folder or a Windows network drive.
            </Text>
            <Box mt={4} role="group" aria-label="Message Backup settings save status" aria-busy={configSavePending}>
                {configSaveInProgress ? (
                    <Text role="status" aria-live="polite" fz="xs" c="dimmed">
                        {CONFIG_SAVE_PROGRESS}
                    </Text>
                ) : configSaveFailed ? (
                    <Text role="alert" fz="xs" c="red.4">
                        {CONFIG_SAVE_ERROR}
                    </Text>
                ) : configSaveConfirmed ? (
                    <Text role="status" aria-live="polite" fz="xs" c="dimmed">
                        {CONFIG_SAVE_CONFIRMED}
                    </Text>
                ) : null}
            </Box>

            {enabled ? (
                <Box mt={12}>
                    <Box role="radiogroup" aria-label="Backup destination type">
                        <Group gap="md">
                            <Radio
                                name="message-backup-destination"
                                label="Local folder"
                                value="folder"
                                checked={destType === 'folder'}
                                disabled={saving('messageBackupDestinationType')}
                                onChange={() => save('messageBackupDestinationType', 'folder')}
                            />
                            <Radio
                                name="message-backup-destination"
                                label="Windows share (SMB)"
                                value="smb"
                                checked={destType === 'smb'}
                                disabled={saving('messageBackupDestinationType')}
                                onChange={() => save('messageBackupDestinationType', 'smb')}
                            />
                        </Group>
                    </Box>

                    {destType === 'folder' ? (
                        <Group mt={12} align="flex-end">
                            <TextInput
                                label="Backup folder"
                                maw="24em"
                                style={{ flexGrow: 1 }}
                                value={folderInput}
                                disabled={saving('messageBackupFolderPath')}
                                placeholder="/Volumes/Backups or any folder"
                                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFolderInput(e.target.value)}
                                onKeyDown={event => {
                                    if (event.key === 'Enter') event.currentTarget.blur();
                                }}
                                onBlur={() => {
                                    // Save once, when the box is left, and only a real change (or a re-save
                                    // after a failed write). Each save can raise a confirmation dialog.
                                    if (
                                        folderInput !== folderPath ||
                                        configMutations.messageBackupFolderPath?.status === 'failed'
                                    ) {
                                        save('messageBackupFolderPath', folderInput);
                                    }
                                }}
                            />
                            <Button
                                type="button"
                                variant="default"
                                disabled={saving('messageBackupFolderPath')}
                                onClick={() => void pickFolder()}
                            >
                                Browse…
                            </Button>
                        </Group>
                    ) : (
                        <Box mt={12}>
                            <TextInput
                                label="Share address"
                                maw="24em"
                                value={url}
                                disabled={saving('messageBackupSmbUrl')}
                                placeholder="smb://server/share"
                                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setUrl(e.target.value)}
                                onBlur={() => {
                                    const normalized = url.trim();
                                    setUrl(normalized);
                                    if (
                                        normalized !== smbUrl ||
                                        configMutations.messageBackupSmbUrl?.status === 'failed'
                                    ) {
                                        save('messageBackupSmbUrl', normalized);
                                    }
                                }}
                            />
                            <Group mt={8} align="flex-start">
                                <TextInput
                                    label="Username"
                                    maw="11.5em"
                                    value={user}
                                    disabled={saving('messageBackupSmbUsername')}
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setUser(e.target.value)}
                                    onBlur={() => {
                                        const normalized = user.trim();
                                        setUser(normalized);
                                        if (
                                            normalized !== smbUsername ||
                                            configMutations.messageBackupSmbUsername?.status === 'failed'
                                        ) {
                                            save('messageBackupSmbUsername', normalized);
                                        }
                                    }}
                                />
                                <TextInput
                                    label="Password"
                                    type="password"
                                    maw="11.5em"
                                    value={password}
                                    disabled={saving('messageBackupSmbPassword')}
                                    placeholder="••••••••"
                                    description="The password is encrypted before storage; only its encryption key is kept in the macOS Keychain. The password is never shown here again. Leave it blank to keep the saved one."
                                    descriptionProps={{ id: passwordHelpId }}
                                    inputWrapperOrder={['label', 'input', 'description', 'error']}
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
                                    onBlur={() => {
                                        if (password.length === 0) return;
                                        const replacement = password;
                                        setPassword('');
                                        save('messageBackupSmbPassword', replacement);
                                    }}
                                />
                            </Group>
                        </Box>
                    )}

                    <Group mt={12} align="flex-end">
                        <NativeSelect
                            label="Back up every"
                            maw="11em"
                            value={interval}
                            disabled={saving('messageBackupInterval')}
                            onChange={event => {
                                const value = event.currentTarget.value;
                                if (value === 'hourly' || value === 'daily' || value === 'weekly') {
                                    save('messageBackupInterval', value);
                                }
                            }}
                            data={[
                                { label: 'Hour', value: 'hourly' },
                                { label: 'Day', value: 'daily' },
                                { label: 'Week', value: 'weekly' }
                            ]}
                        />
                        <TextInput
                            label="Keep last (snapshots)"
                            type="number"
                            maw="11em"
                            min={1}
                            step={1}
                            value={retainInput}
                            disabled={saving('messageBackupRetainSnapshots')}
                            description={
                                <>
                                    Only database snapshots are pruned — exported conversations and attachments are an
                                    archive and are never deleted from the backup.
                                </>
                            }
                            error={retainError || undefined}
                            errorProps={{ role: 'alert' }}
                            inputWrapperOrder={['label', 'input', 'description', 'error']}
                            onChange={event => {
                                setRetainError('');
                                setRetainInput(event.currentTarget.value);
                            }}
                            onKeyDown={event => {
                                if (event.key === 'Enter') event.currentTarget.blur();
                            }}
                            onBlur={() => {
                                // Save once, when the box is left. An empty or invalid entry is refused
                                // (never replaced by a default) and the saved value comes back.
                                const text = retainInput.trim();
                                const parsed = Number(text);
                                if (text === '' || !Number.isSafeInteger(parsed) || parsed < 1) {
                                    setRetainInput(String(retain));
                                    setRetainError(RETAIN_ERROR);
                                    return;
                                }
                                setRetainError('');
                                setRetainInput(String(parsed));
                                if (
                                    parsed !== retain ||
                                    configMutations.messageBackupRetainSnapshots?.status === 'failed'
                                ) {
                                    save('messageBackupRetainSnapshots', parsed);
                                }
                            }}
                        />
                    </Group>

                    <Group mt={16}>
                        <Button
                            type="button"
                            variant="default"
                            loading={testing}
                            disabled={controlsBusy || configBlocksActions}
                            onClick={() => testConnection()}
                        >
                            Test connection
                        </Button>
                        <Button
                            type="button"
                            variant="default"
                            loading={starting}
                            disabled={controlsBusy || configBlocksActions}
                            onClick={() => backupNow()}
                        >
                            Back up now
                        </Button>
                    </Group>

                    <Box mt={12}>
                        {visibleNotice ? (
                            <Text fz="sm" c="red" role="alert" mb={4}>
                                {visibleNotice}
                            </Text>
                        ) : null}
                        <Box
                            ref={statusRegionRef}
                            role="region"
                            aria-label="Message backup status"
                            aria-busy={statusBusy}
                            aria-live="polite"
                            aria-atomic={true}
                            tabIndex={-1}
                        >
                            {isTesting ? (
                                <Text fz="sm" c="dimmed">
                                    Testing backup destination…
                                </Text>
                            ) : isRunning ? (
                                <Box maw="24em">
                                    <Text fz="sm">
                                        Backing up…{' '}
                                        {attachmentProgress !== null
                                            ? `copying attachments (${runningActivity?.copied ?? 0} of ` +
                                              `${runningActivity?.total ?? 0})`
                                            : (runningActivity?.phase ?? 'working')}
                                    </Text>
                                    {attachmentProgress !== null ? (
                                        <Progress
                                            mt={4}
                                            animated
                                            value={attachmentProgress}
                                            aria-label="Message backup attachment progress"
                                        />
                                    ) : null}
                                </Box>
                            ) : !uiState.statusView.hasSnapshot ? (
                                uiState.statusView.wait === 'visible' ? (
                                    <Text fz="sm" c="dimmed">
                                        Checking backup status…
                                    </Text>
                                ) : null
                            ) : lastRun ? (
                                <Text fz="sm" c={lastRun.status === 'failed' ? 'red' : 'dimmed'}>
                                    {lastRun.status === 'failed'
                                        ? LAST_BACKUP_ERROR
                                        : `Last backup: ${new Date(lastRun.finishedAt ?? lastRun.startedAt).toLocaleString()} — ` +
                                          `${lastRun.chatsExported ?? 0} conversation(s), ${lastRun.attachmentsCopied ?? 0} ` +
                                          `attachment(s) (${fmtBytes(lastRun.bytesCopied)})`}
                                </Text>
                            ) : (
                                <Text fz="sm" c="dimmed">
                                    No backups yet.
                                </Text>
                            )}
                        </Box>
                    </Box>
                </Box>
            ) : null}
        </Box>
    );
};

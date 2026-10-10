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

type RunningStatusEvent = Extract<MessageBackupStatusEvent, { state: 'running' }>;
type TerminalStatusEvent = Extract<MessageBackupStatusEvent, { state: 'success' | 'failed' }>;

type BufferedRunEvents = {
    latestRunning?: RunningStatusEvent;
    terminal?: TerminalStatusEvent;
};

type ActionLease = {
    token: number;
    kind: ActionKind;
    truthRevisionAtStart: number;
    visibleTimer: ReturnType<typeof setTimeout> | null;
    visibleExpired: boolean;
    bufferedByRunId: Map<string, BufferedRunEvents>;
    statusObservedRunIds: Set<string>;
    statusCompletedRunIds: Set<string>;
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
    'message_backup_enabled',
    'message_backup_destination_type',
    'message_backup_folder_path',
    'message_backup_smb_url',
    'message_backup_smb_username',
    'message_backup_smb_password',
    'message_backup_interval',
    'message_backup_retain_snapshots'
] as const satisfies readonly ConfigKey[];
const MESSAGE_BACKUP_PASSWORD_KEY = 'message_backup_smb_password' as const satisfies ConfigKey;
const runIdOf = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

let backupFolderPickerTask: Promise<string | null> | null = null;

const pickBackupFolder = (): Promise<string | null> => {
    if (backupFolderPickerTask) return backupFolderPickerTask;

    // Publish the renderer owner before the native bridge can run. A remounted field joins the
    // exact dialog already in progress instead of admitting a second, out-of-order selection.
    const task = Promise.resolve().then(() => invoke('pick-folder'));
    backupFolderPickerTask = task;
    void task.then(
        () => {
            if (backupFolderPickerTask === task) backupFolderPickerTask = null;
        },
        () => {
            if (backupFolderPickerTask === task) backupFolderPickerTask = null;
        }
    );
    return task;
};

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

const bufferRunEvent = (lease: ActionLease, data: MessageBackupStatusEvent): boolean => {
    const runId = runIdOf(data.runId);
    if (runId === null) return false;
    if (!lease.bufferedByRunId.has(runId) && lease.bufferedByRunId.size >= 8) return false;
    const buffered = lease.bufferedByRunId.get(runId) ?? {};
    if (data.state === 'running') {
        if (!buffered.terminal) buffered.latestRunning = data;
    } else {
        buffered.terminal = data;
    }
    lease.bufferedByRunId.set(runId, buffered);
    return data.state === 'success' || data.state === 'failed';
};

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
    const enabled: boolean = useAppSelector(s => s.config.message_backup_enabled) ?? false;
    const destType: string = useAppSelector(s => s.config.message_backup_destination_type) ?? 'folder';
    const folderPath: string = useAppSelector(s => s.config.message_backup_folder_path) ?? '';
    const smbUrl: string = useAppSelector(s => s.config.message_backup_smb_url) ?? '';
    const smbUsername: string = useAppSelector(s => s.config.message_backup_smb_username) ?? '';
    const interval: string = useAppSelector(s => s.config.message_backup_interval) ?? 'daily';
    const retain: number = useAppSelector(s => s.config.message_backup_retain_snapshots) ?? 7;
    const configMutations = useAppSelector(s => s.configMutations);
    const configSavePending = MESSAGE_BACKUP_CONFIG_KEYS.some(key => configMutations[key]?.status === 'pending');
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

    const replayBufferedRun = useCallback(
        (lease: ActionLease, runId: string | null): boolean => {
            if (runId === null) return false;
            const buffered = lease.bufferedByRunId.get(runId);
            lease.bufferedByRunId.delete(runId);
            if (!buffered) return false;
            if (buffered.latestRunning) applySocketEvent(buffered.latestRunning);
            return buffered.terminal ? applySocketEvent(buffered.terminal) : false;
        },
        [applySocketEvent]
    );

    const commitStatusSnapshot = useCallback((result: MessageBackupStatusResult): void => {
        const pendingAction = actionLease.current;
        const currentActivity = activity.current;
        let nextActivity = activityFromStatus(result, currentActivity);

        if (pendingAction?.kind === 'run') {
            const reportedRunId = result.running ? runIdOf(result.runId) : null;
            if (reportedRunId !== null) pendingAction.statusObservedRunIds.add(reportedRunId);
            if (!result.running) {
                for (const observedRunId of pendingAction.statusObservedRunIds) {
                    pendingAction.statusCompletedRunIds.add(observedRunId);
                }
            }

            if (!result.running && !result.testing) {
                if (currentActivity.kind === 'starting' && currentActivity.token === pendingAction.token) {
                    // An idle snapshot cannot decide an admitted request that has not answered yet.
                    nextActivity = currentActivity;
                }
            }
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
            const pendingAction = actionLease.current;
            if (pendingAction?.kind === 'run') {
                // Until the POST identifies its run, even identified socket events may belong to
                // an older run. Quarantine a bounded set and replay only the matching run later.
                if (bufferRunEvent(pendingAction, data)) void refreshStatus();
                return;
            }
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
        if (folderPickerInFlight.current) return;
        folderPickerInFlight.current = true;
        try {
            const path = await pickBackupFolder();
            if (!mounted.current || path === null) return;
            save('message_backup_folder_path', path);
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
        const lease: ActionLease = {
            token,
            kind,
            truthRevisionAtStart: truthRevision.current,
            visibleTimer: null,
            visibleExpired: false,
            bufferedByRunId: new Map(),
            statusObservedRunIds: new Set(),
            statusCompletedRunIds: new Set()
        };
        actionLease.current = lease;
        statusRegionRef.current?.focus({ preventScroll: true });
        dispatchUi({ type: 'action-start', token: lease.token, kind });
        if (kind === 'run') {
            // Starting is token-owned operational truth. Advancing the revision here fences any
            // status GET admitted before this request without treating its eventual answer as new.
            commitActivity({ kind: 'starting', token });
            lease.truthRevisionAtStart = truthRevision.current;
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

    const clearOwnedStarting = (lease: ActionLease): void => {
        const current = activity.current;
        if (current.kind === 'starting' && current.token === lease.token) {
            commitActivity({ kind: 'idle' });
        }
    };

    const applyRunResult = (lease: ActionLease, runId: string | null, phase: string): boolean => {
        const current = activity.current;
        if (runId !== null && lease.statusCompletedRunIds.has(runId)) {
            lease.bufferedByRunId.delete(runId);
            return false;
        }
        if (current.kind === 'running') {
            if (current.runId !== null && runId !== null && current.runId !== runId) return false;
            if (current.runId !== null || runId === null) return true;
            commitActivity({ ...current, runId });
            return true;
        }
        if (current.kind === 'terminal' || current.kind === 'testing') return false;
        commitActivity({ kind: 'running', runId, phase });
        return true;
    };

    const backupNow = async (): Promise<void> => {
        const lease = beginAction('run');
        if (!lease) return;
        try {
            const result = await adminContractClient.runMessageBackupNow();
            if (!mounted.current || actionLease.current?.token !== lease.token) return;

            const timelyOutcome = !lease.visibleExpired && truthRevision.current === lease.truthRevisionAtStart;
            if (result.busy === 'connection-test') {
                if (
                    activity.current.kind === 'idle' ||
                    (activity.current.kind === 'starting' && activity.current.token === lease.token)
                ) {
                    commitActivity({ kind: 'testing' });
                }
                if (timelyOutcome) {
                    showErrorToast({
                        id: 'msg-backup',
                        duration: 5000,
                        description: 'A connection test is already running'
                    });
                }
            } else if (result.alreadyRunning || result.busy === 'backup') {
                const runId = runIdOf(result.runId);
                const accepted = applyRunResult(lease, runId, 'working');
                if (accepted) replayBufferedRun(lease, runId);
                if (timelyOutcome) {
                    showErrorToast({
                        id: 'msg-backup',
                        duration: 5000,
                        description: 'A backup is already running'
                    });
                }
            } else if (result.started) {
                const runId = runIdOf(result.runId);
                const accepted = applyRunResult(lease, runId, 'mounting');
                if (accepted) replayBufferedRun(lease, runId);
                if (timelyOutcome) {
                    showSuccessToast({ id: 'msg-backup', duration: 4000, description: 'Backup started' });
                }
            } else {
                clearOwnedStarting(lease);
                if (timelyOutcome) {
                    showErrorToast({ id: 'msg-backup', duration: 6000, description: 'The backup did not start' });
                }
            }
            lease.bufferedByRunId.clear();
        } catch {
            if (!mounted.current || actionLease.current?.token !== lease.token) return;
            // A late failure is still reported, unless newer status already shows what happened.
            const outcomeStillCurrent = truthRevision.current === lease.truthRevisionAtStart;
            clearOwnedStarting(lease);
            if (outcomeStillCurrent) {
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
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('message_backup_enabled', e.target.checked)}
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
                                onChange={() => save('message_backup_destination_type', 'folder')}
                            />
                            <Radio
                                name="message-backup-destination"
                                label="Windows share (SMB)"
                                value="smb"
                                checked={destType === 'smb'}
                                onChange={() => save('message_backup_destination_type', 'smb')}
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
                                        configMutations.message_backup_folder_path?.status === 'failed'
                                    ) {
                                        save('message_backup_folder_path', folderInput);
                                    }
                                }}
                            />
                            <Button type="button" variant="default" onClick={() => void pickFolder()}>
                                Browse…
                            </Button>
                        </Group>
                    ) : (
                        <Box mt={12}>
                            <TextInput
                                label="Share address"
                                maw="24em"
                                value={url}
                                placeholder="smb://server/share"
                                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setUrl(e.target.value)}
                                onBlur={() => {
                                    const normalized = url.trim();
                                    setUrl(normalized);
                                    if (
                                        normalized !== smbUrl ||
                                        configMutations.message_backup_smb_url?.status === 'failed'
                                    ) {
                                        save('message_backup_smb_url', normalized);
                                    }
                                }}
                            />
                            <Group mt={8} align="flex-start">
                                <TextInput
                                    label="Username"
                                    maw="11.5em"
                                    value={user}
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setUser(e.target.value)}
                                    onBlur={() => {
                                        const normalized = user.trim();
                                        setUser(normalized);
                                        if (
                                            normalized !== smbUsername ||
                                            configMutations.message_backup_smb_username?.status === 'failed'
                                        ) {
                                            save('message_backup_smb_username', normalized);
                                        }
                                    }}
                                />
                                <TextInput
                                    label="Password"
                                    type="password"
                                    maw="11.5em"
                                    value={password}
                                    placeholder="••••••••"
                                    description="The password is encrypted before storage; only its encryption key is kept in the macOS Keychain. The password is never shown here again. Leave it blank to keep the saved one."
                                    descriptionProps={{ id: passwordHelpId }}
                                    inputWrapperOrder={['label', 'input', 'description', 'error']}
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
                                    onBlur={() => {
                                        if (password.length === 0) return;
                                        const replacement = password;
                                        setPassword('');
                                        save('message_backup_smb_password', replacement);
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
                            onChange={event => {
                                const value = event.currentTarget.value;
                                if (value === 'hourly' || value === 'daily' || value === 'weekly') {
                                    save('message_backup_interval', value);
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
                                    configMutations.message_backup_retain_snapshots?.status === 'failed'
                                ) {
                                    save('message_backup_retain_snapshots', parsed);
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

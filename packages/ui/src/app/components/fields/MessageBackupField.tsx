import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Box, Text, TextInput, Switch, Button, Group, NativeSelect, Radio, Progress } from '@mantine/core';
import {
    AdminDashboardEvents,
    parseMessageBackupStatusEvent,
    type MessageBackupStatusEvent,
    type MessageBackupStatusResult,
    type RunMessageBackupNowResult
} from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { ApiError, invoke, onEvent, offEvent } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useConfigSaveState } from '../../hooks/UseConfigSaveState';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { configItem, type ConfigKey, type ConfigValueMap } from '../../configContract';

type BackupActivity =
    | { kind: 'idle' }
    | { kind: 'testing' }
    // Back up now was clicked and nothing has answered it or shown a run since.
    | { kind: 'starting' }
    | {
          kind: 'running';
          runId: string | null;
          phase: string;
          copied?: number;
          total?: number;
      }
    | { kind: 'terminal'; runId: string; outcome: 'success' | 'failed' };

type ActionKind = 'run' | 'test';
type ActionAnswer = { kind: 'run'; reply: RunMessageBackupNowResult } | { kind: 'test'; root: string };

const IDLE: BackupActivity = { kind: 'idle' };
const STARTING: BackupActivity = { kind: 'starting' };

const STATUS_POLL_INTERVAL_MS = 5000;
// After this long a status read or an action shows a notice; neither stops waiting.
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
// Back up now and Test connection exclude one another, and an SMB mount can keep either running for
// minutes after the page is left, so they are one action for the whole page (see UseAdminAction.ts).
const MESSAGE_BACKUP_ACTION = 'message-backup-action';
// One folder dialog at a time: Browse clicks while it is open are ignored.
const MESSAGE_BACKUP_PICK_FOLDER = 'message-backup-pick-folder';

const runBackupAction = async (kind: ActionKind): Promise<ActionAnswer> =>
    kind === 'run'
        ? { kind, reply: await adminContractClient.runMessageBackupNow() }
        : { kind, root: (await adminContractClient.testMessageBackupConnection()).root };
const pickBackupFolder = (): Promise<string | null> => invoke('pick-folder');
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
    const configSave = useConfigSaveState(MESSAGE_BACKUP_CONFIG_KEYS);
    const rememberFocus = useSaveFocusReturn(configSave.pending);
    const configSaveFailed = !configSave.pending && configSave.failed;
    const configSaveConfirmed =
        !configSave.pending &&
        !configSave.failed &&
        MESSAGE_BACKUP_CONFIG_KEYS.some(
            key => key !== MESSAGE_BACKUP_PASSWORD_KEY && configMutations[key]?.status === 'confirmed'
        );

    const [folderInput, setFolderInput] = useState(folderPath);
    const [url, setUrl] = useState(smbUrl);
    const [user, setUser] = useState(smbUsername);
    const [password, setPassword] = useState('');
    const [retainInput, setRetainInput] = useState(String(retain));
    const [retainError, setRetainError] = useState('');
    const statusRegionRef = useRef<HTMLDivElement | null>(null);
    const enabledHelpId = useId();
    const passwordHelpId = useId();

    const backupAction = useAdminAction(MESSAGE_BACKUP_ACTION, runBackupAction, {
        // The 4 s notice; the action goes on.
        overdueMs: ACTION_REQUEST_TIMEOUT_MS,
        // Runs after the field has rendered, so what it uses below is set by then.
        onSettled: outcome => {
            if (outcome.ok) {
                const answer = outcome.result;
                if (answer.kind === 'run') {
                    // A reply after the 4 s notice gets no toast.
                    applyRunReply(answer.reply, outcome.announce && !outcome.late);
                } else if (outcome.announce) {
                    // Shown even after the 4 s notice: nothing else shows it, and the time may have gone
                    // into the confirmation dialog or a slow SMB mount.
                    showSuccessToast({
                        id: 'msg-backup',
                        duration: 5000,
                        description: `Destination is writable (${answer.root})`
                    });
                }
            } else if (outcome.args[0] === 'test') {
                if (outcome.announce) {
                    // Our own fixed sentence for the one reviewed error type; server text is never shown.
                    const notConfigured =
                        outcome.error instanceof ApiError &&
                        outcome.error.type === 'message_backup_destination_not_configured';
                    showErrorToast({
                        id: 'msg-backup',
                        duration: 8000,
                        description: notConfigured
                            ? destType === 'smb'
                                ? 'No SMB share address is configured.'
                                : 'No backup folder is configured.'
                            : TEST_CONNECTION_ERROR
                    });
                }
            } else if (activityRef.current.kind === 'starting') {
                // A failure is still reported, even late, unless a socket event or a status read already
                // showed what happened (for example, the run's progress).
                commitActivity(IDLE);
                if (outcome.announce) {
                    showErrorToast({ id: 'msg-backup', duration: 6000, description: START_BACKUP_ERROR });
                }
            }
            // Every answer is followed by a status read (one shown again after leaving the page reads
            // when it mounts).
            void refreshStatus();
        }
    });
    const folderPicker = useAdminAction(MESSAGE_BACKUP_PICK_FOLDER, pickBackupFolder, {
        onSettled: outcome => {
            if (!outcome.announce) return;
            if (!outcome.ok) {
                showErrorToast({ id: 'msg-backup-folder', duration: 8000, description: PICK_FOLDER_ERROR });
            } else if (outcome.result !== null) {
                save('messageBackupFolderPath', outcome.result);
            }
        }
    });

    // What the field shows, from status reads, socket events and the action's answers. A copy of the
    // field shown again while Back up now still waits for its answer starts as 'starting', like the copy
    // that was clicked.
    const [activity, setActivity] = useState<BackupActivity>(() =>
        backupAction.running?.args[0] === 'run' ? STARTING : IDLE
    );
    const activityRef = useRef(activity);
    const [snapshot, setSnapshot] = useState<MessageBackupStatusResult | null>(null);
    const [statusNotice, setStatusNotice] = useState<string | null>(null);
    // The first read answered or ran past its notice ("Checking backup status..." until then).
    const [statusWaitOver, setStatusWaitOver] = useState(false);
    const mountedRef = useRef(false);
    // The status read out now. It has no deadline and goes through the desktop shell, so one is out at a
    // time; newer truth (Back up now, a socket event or an action's answer) marks it outdated.
    const statusReadRef = useRef<{ outdated: boolean; notice?: ReturnType<typeof setTimeout> } | null>(null);
    // A read was asked for while one was out (or the one out was outdated): one more goes out after it.
    const statusAskedRef = useRef(false);

    const commitActivity = useCallback((nextActivity: BackupActivity): void => {
        activityRef.current = nextActivity;
        setActivity(nextActivity);
        // A status read still out began before this; none of its answer is used.
        if (statusReadRef.current) statusReadRef.current.outdated = true;
    }, []);

    const applySnapshot = useCallback((result: MessageBackupStatusResult): void => {
        const current = activityRef.current;
        let nextActivity = activityFromStatus(result, current);
        // An idle snapshot cannot decide a Back up now that has not answered yet.
        if (current.kind === 'starting' && !result.running && !result.testing) nextActivity = current;
        if (nextActivity !== current) {
            activityRef.current = nextActivity;
            setActivity(nextActivity);
        }
        setSnapshot(result);
        setStatusNotice(null);
        setStatusWaitOver(true);
    }, []);

    // One status read at a time: a read asked for while one is out goes out when it ends (one, however
    // many asked), and an outdated read's answer is not used at all, so one more read follows it.
    const refreshStatus = useCallback(async (): Promise<void> => {
        if (!mountedRef.current) return;
        if (statusReadRef.current !== null) {
            statusAskedRef.current = true;
            return;
        }
        do {
            statusAskedRef.current = false;
            const read: { outdated: boolean; notice?: ReturnType<typeof setTimeout> } = { outdated: false };
            statusReadRef.current = read;
            // The notice does not stop the read: its late answer is still shown.
            read.notice = setTimeout(() => {
                if (statusReadRef.current !== read) return;
                setStatusNotice(STATUS_PENDING_ERROR);
                setStatusWaitOver(true);
            }, STATUS_REQUEST_TIMEOUT_MS);
            try {
                const result = await adminContractClient.getMessageBackupStatus();
                if (statusReadRef.current !== read) return;
                // A snapshot that began before newer truth is not used at all, history included.
                if (read.outdated) statusAskedRef.current = true;
                else applySnapshot(result);
            } catch {
                if (statusReadRef.current !== read) return;
                if (read.outdated) {
                    statusAskedRef.current = true;
                } else {
                    setStatusNotice(STATUS_RETRY_ERROR);
                    setStatusWaitOver(true);
                }
            } finally {
                clearTimeout(read.notice);
                if (statusReadRef.current === read) statusReadRef.current = null;
            }
        } while (mountedRef.current && statusAskedRef.current);
    }, [applySnapshot]);

    // Once a socket event or a status read has replaced this click's 'starting' state, the reply no longer
    // changes the shown state: it travels separately and may be older than what they showed, and the
    // status read that follows every answer settles the field.
    const applyRunReply = (reply: RunMessageBackupNowResult, toast: boolean): void => {
        const replyIsNewest = activityRef.current.kind === 'starting';
        if (reply.busy === 'connection-test') {
            if (replyIsNewest) commitActivity({ kind: 'testing' });
            if (toast) {
                showErrorToast({ id: 'msg-backup', duration: 5000, description: 'A connection test is already running' });
            }
        } else if (reply.alreadyRunning || reply.busy === 'backup') {
            if (replyIsNewest) commitActivity({ kind: 'running', runId: runIdOf(reply.runId), phase: 'working' });
            if (toast) showErrorToast({ id: 'msg-backup', duration: 5000, description: 'A backup is already running' });
        } else if (reply.started) {
            if (replyIsNewest) commitActivity({ kind: 'running', runId: runIdOf(reply.runId), phase: 'mounting' });
            if (toast) showSuccessToast({ id: 'msg-backup', duration: 4000, description: 'Backup started' });
        } else {
            if (replyIsNewest) commitActivity(IDLE);
            if (toast) showErrorToast({ id: 'msg-backup', duration: 6000, description: 'The backup did not start' });
        }
    };

    // At the action's 4 s notice, read the status: the run may already show while the reply waits.
    const actionOverdue = backupAction.running?.overdue === true;
    useEffect(() => {
        if (actionOverdue) void refreshStatus();
    }, [actionOverdue, refreshStatus]);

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

    useEffect(() => {
        mountedRef.current = true;
        void refreshStatus();
        const poller = window.setInterval(() => void refreshStatus(), STATUS_POLL_INTERVAL_MS);
        const onStatus = (raw: unknown): void => {
            const data = parseMessageBackupStatusEvent(raw);
            if (data === null) return;
            // bbd sends each event to its primary, TLS and tunnel Socket.IO servers. This page holds one
            // connection to one of them, which delivers the events in the order bbd sent them, and bbd
            // runs one backup at a time, so the newest event always describes the newest run. Apply each
            // event as it comes, even while 'Back up now' still waits for its reply: that reply comes
            // back another way (the shell bridge) and often arrives later.
            const transition = socketTransition(activityRef.current, data);
            if (!transition) return;
            commitActivity(transition.activity);
            if (transition.terminal) void refreshStatus();
        };
        onEvent(AdminDashboardEvents.messageBackupStatus.name, onStatus);
        return () => {
            mountedRef.current = false;
            window.clearInterval(poller);
            offEvent(AdminDashboardEvents.messageBackupStatus.name, onStatus);
            statusAskedRef.current = false;
            const read = statusReadRef.current;
            statusReadRef.current = null;
            clearTimeout(read?.notice);
        };
    }, [commitActivity, refreshStatus]);

    const save = <K extends ConfigKey>(name: K, value: ConfigValueMap[K]): void => {
        rememberFocus();
        dispatch(setConfig(configItem(name, value)));
    };

    const running = backupAction.running;
    const actionVisible = running !== null && !running.overdue;
    const starting = actionVisible && running.args[0] === 'run';
    const testing = actionVisible && running.args[0] === 'test';
    const isRunning = activity.kind === 'running';
    const isTesting = testing || activity.kind === 'testing';
    const controlsBusy = backupAction.busy || isRunning || activity.kind === 'testing';
    const hasUnsavedConfigDraft =
        (destType === 'folder' && folderInput !== folderPath) ||
        (destType === 'smb' && (url !== smbUrl || user !== smbUsername || password.length > 0)) ||
        retainInput !== String(retain);
    const configSaveInProgress = configSave.pending || hasUnsavedConfigDraft;
    const configBlocksActions = configSaveInProgress || configSaveFailed;
    // aria-busy means this region is not ready to announce updates. A confirmed long-running
    // backup/test remains live and announceable; only visible request waits make it busy.
    const statusBusy = !statusWaitOver || actionVisible;
    const visibleNotice = running?.overdue ? ACTION_PENDING_NOTICE : statusNotice;
    const lastRun = snapshot?.runs.find(run => run.status !== 'running') ?? null;
    const runningActivity = activity.kind === 'running' ? activity : null;
    const attachmentProgress =
        runningActivity?.phase === 'attachments' &&
        typeof runningActivity.copied === 'number' &&
        Number.isFinite(runningActivity.copied) &&
        typeof runningActivity.total === 'number' &&
        Number.isFinite(runningActivity.total) &&
        runningActivity.total > 0
            ? Math.max(0, Math.min(100, Math.round((runningActivity.copied / runningActivity.total) * 100)))
            : null;

    // pendingNow() also sees a setting saved earlier in this same event, before React shows it, and
    // start() refuses while Back up now or Test connection runs, also from this same event.
    const startAction = (kind: ActionKind): void => {
        if (controlsBusy || configBlocksActions || configSave.pendingNow() || !backupAction.start(kind)) return;
        statusRegionRef.current?.focus({ preventScroll: true });
        // 'starting' is newer than a status read sent before the click: that read's answer is not used.
        if (kind === 'run') commitActivity(STARTING);
    };

    const browseFolder = (): void => {
        folderPicker.start();
    };

    return (
        <Box>
            <Switch
                checked={enabled}
                disabled={configSave.saving('messageBackupEnabled')}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('messageBackupEnabled', e.target.checked)}
                label="Automatically back up messages and attachments"
                aria-describedby={enabledHelpId}
            />
            <Text id={enabledHelpId} fz="xs" c="dimmed" mt={4}>
                Each run saves a dated copy of the Messages database, a readable JSON file per conversation, and any new
                attachments — to a folder or a Windows network drive.
            </Text>
            <Box mt={4} role="group" aria-label="Message Backup settings save status" aria-busy={configSave.pending}>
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
                                disabled={configSave.saving('messageBackupDestinationType')}
                                onChange={() => save('messageBackupDestinationType', 'folder')}
                            />
                            <Radio
                                name="message-backup-destination"
                                label="Windows share (SMB)"
                                value="smb"
                                checked={destType === 'smb'}
                                disabled={configSave.saving('messageBackupDestinationType')}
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
                                disabled={configSave.saving('messageBackupFolderPath')}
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
                                disabled={configSave.saving('messageBackupFolderPath')}
                                onClick={browseFolder}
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
                                disabled={configSave.saving('messageBackupSmbUrl')}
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
                                    disabled={configSave.saving('messageBackupSmbUsername')}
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
                                    disabled={configSave.saving('messageBackupSmbPassword')}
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
                            disabled={configSave.saving('messageBackupInterval')}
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
                            disabled={configSave.saving('messageBackupRetainSnapshots')}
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
                            onClick={() => startAction('test')}
                        >
                            Test connection
                        </Button>
                        <Button
                            type="button"
                            variant="default"
                            loading={starting}
                            disabled={controlsBusy || configBlocksActions}
                            onClick={() => startAction('run')}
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
                            ) : snapshot === null ? (
                                !statusWaitOver ? (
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

import React, { useEffect, useState } from 'react';
import {
    Box,
    Text,
    TextInput,
    Switch,
    Button,
    Group,
    NumberInput,
    Select,
    SegmentedControl,
    Progress
} from '@mantine/core';
import { invoke, onEvent, offEvent } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';

type BackupRunDto = {
    status: 'running' | 'success' | 'failed';
    startedAt: number;
    finishedAt?: number;
    error?: string;
    chatsExported?: number;
    attachmentsCopied?: number;
    bytesCopied?: number;
};

type BackupStatusDto = {
    running: boolean;
    nextDueAt: number | null;
    runs: BackupRunDto[];
};

const fmtBytes = (n?: number): string => {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n;
    let u = 0;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
    return `${v.toFixed(v >= 10 || u === 0 ? 0 : 1)} ${units[u]}`;
};

/**
 * Message Backup — periodic archive of the Messages database (dated snapshots),
 * readable per-conversation JSON exports, and incremental attachment copies, to a
 * local folder or a Windows (SMB) network share the server connects to itself.
 * The bbd `message-backup` service does the work; this persists its config and shows
 * live run status via the `message-backup-status` socket event.
 */
export const MessageBackupField = (): JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = (useAppSelector(s => s.config.message_backup_enabled) ?? false);
    const destType: string = (useAppSelector(s => s.config.message_backup_destination_type) ?? 'folder');
    const folderPath: string = (useAppSelector(s => s.config.message_backup_folder_path) ?? '');
    const smbUrl: string = (useAppSelector(s => s.config.message_backup_smb_url) ?? '');
    const smbUsername: string = (useAppSelector(s => s.config.message_backup_smb_username) ?? '');
    const interval: string = (useAppSelector(s => s.config.message_backup_interval) ?? 'daily');
    const retain: number = (useAppSelector(s => s.config.message_backup_retain_snapshots) ?? 7);

    const [url, setUrl] = useState(smbUrl);
    const [user, setUser] = useState(smbUsername);
    const [password, setPassword] = useState('');
    const [status, setStatus] = useState<BackupStatusDto | null>(null);
    const [live, setLive] = useState<Record<string, any> | null>(null);
    const [testing, setTesting] = useState(false);

    useEffect(() => { setUrl(smbUrl); }, [smbUrl]);
    useEffect(() => { setUser(smbUsername); }, [smbUsername]);

    const refreshStatus = (): void => {
        invoke('message-backup-status').then((r: any) => setStatus(r ?? null)).catch(() => undefined);
    };

    useEffect(() => {
        refreshStatus();
        const onStatus = (data: any): void => {
            setLive(data);
            if (data?.state === 'success' || data?.state === 'failed') refreshStatus();
        };
        onEvent('message-backup-status', onStatus);
        return () => offEvent('message-backup-status', onStatus);
    }, []);

    const save = (name: string, value: any): void => { dispatch(setConfig({ name, value })); };

    const pickFolder = async (): Promise<void> => {
        const picked = (await invoke('pick-folder')) as { path: string | null };
        if (picked?.path) save('message_backup_folder_path', picked.path);
    };

    const testConnection = async (): Promise<void> => {
        setTesting(true);
        try {
            const r: any = await invoke('message-backup-test-connection');
            showSuccessToast({ id: 'msg-backup', duration: 5000, description: `Destination is writable (${r?.root ?? 'ok'})` });
        } catch (e: any) {
            showErrorToast({ id: 'msg-backup', duration: 8000, description: e?.message ?? 'Could not reach the backup destination' });
        } finally {
            setTesting(false);
        }
    };

    const backupNow = async (): Promise<void> => {
        try {
            const r: any = await invoke('message-backup-run-now');
            if (r?.alreadyRunning) {
                showErrorToast({ id: 'msg-backup', duration: 5000, description: 'A backup is already running' });
            } else {
                showSuccessToast({ id: 'msg-backup', duration: 4000, description: 'Backup started' });
                setLive({ state: 'running', phase: 'mounting' });
            }
        } catch (e: any) {
            showErrorToast({ id: 'msg-backup', duration: 6000, description: e?.message ?? 'Could not start the backup' });
        }
    };

    const isRunning = live?.state === 'running' || (status?.running ?? false);
    const lastRun = status?.runs?.find(r => r.status !== 'running') ?? null;

    return (
        <Box>
            <Switch
                checked={enabled}
                onChange={(e: any) => save('message_backup_enabled', e.target.checked)}
                label='Automatically back up messages and attachments'
            />
            <Text fz='xs' c='dimmed' mt={4}>
                Each run saves a dated copy of the Messages database, a readable JSON file per
                conversation, and any new attachments — to a folder or a Windows network drive.
            </Text>

            {enabled ? (
                <Box mt={12}>
                    <SegmentedControl
                        value={destType}
                        onChange={(v: string) => save('message_backup_destination_type', v)}
                        data={[
                            { label: 'Local folder', value: 'folder' },
                            { label: 'Windows share (SMB)', value: 'smb' }
                        ]}
                    />

                    {destType === 'folder' ? (
                        <Group mt={12} align='flex-end'>
                            <TextInput
                                label='Backup folder'
                                maw='24em'
                                style={{ flexGrow: 1 }}
                                value={folderPath}
                                placeholder='/Volumes/Backups or any folder'
                                onChange={(e: any) => save('message_backup_folder_path', e.target.value)}
                            />
                            <Button variant='default' onClick={() => pickFolder()}>Browse…</Button>
                        </Group>
                    ) : (
                        <Box mt={12}>
                            <TextInput
                                label='Share address'
                                maw='24em'
                                value={url}
                                placeholder='smb://server/share'
                                onChange={(e: any) => setUrl(e.target.value)}
                                onBlur={() => save('message_backup_smb_url', url.trim())}
                            />
                            <Group mt={8}>
                                <TextInput
                                    label='Username'
                                    maw='11.5em'
                                    value={user}
                                    onChange={(e: any) => setUser(e.target.value)}
                                    onBlur={() => save('message_backup_smb_username', user.trim())}
                                />
                                <TextInput
                                    label='Password'
                                    type='password'
                                    maw='11.5em'
                                    value={password}
                                    placeholder='••••••••'
                                    onChange={(e: any) => setPassword(e.target.value)}
                                    onBlur={() => {
                                        if (password.length > 0) save('message_backup_smb_password', password);
                                    }}
                                />
                            </Group>
                            <Text fz='xs' c='dimmed' mt={4}>
                                The password is stored in the macOS Keychain and never shown here again.
                                Leave it blank to keep the saved one.
                            </Text>
                        </Box>
                    )}

                    <Group mt={12} align='flex-end'>
                        <Select
                            label='Back up every'
                            maw='11em'
                            value={interval}
                            onChange={(v: any) => { if (v) save('message_backup_interval', v); }}
                            data={[
                                { label: 'Hour', value: 'hourly' },
                                { label: 'Day', value: 'daily' },
                                { label: 'Week', value: 'weekly' }
                            ]}
                        />
                        <NumberInput
                            label='Keep last (snapshots)'
                            maw='11em'
                            min={1}
                            value={retain}
                            onChange={(v: any) => save('message_backup_retain_snapshots', Number(v) || 7)}
                        />
                    </Group>
                    <Text fz='xs' c='dimmed' mt={4}>
                        Only database snapshots are pruned — exported conversations and attachments are
                        an archive and are never deleted from the backup.
                    </Text>

                    <Group mt={16}>
                        <Button variant='default' loading={testing} onClick={() => testConnection()}>
                            Test connection
                        </Button>
                        <Button variant='default' disabled={isRunning} onClick={() => backupNow()}>
                            Back up now
                        </Button>
                    </Group>

                    <Box mt={12}>
                        {isRunning ? (
                            <Box maw='24em'>
                                <Text fz='sm'>
                                    Backing up… {live?.phase === 'attachments' && live?.total
                                        ? `copying attachments (${live.copied ?? 0} of ${live.total})`
                                        : (live?.phase ?? 'working')}
                                </Text>
                                <Progress
                                    mt={4}
                                    animated
                                    value={live?.phase === 'attachments' && live?.total
                                        ? Math.round(((live.copied ?? 0) / live.total) * 100)
                                        : 100}
                                />
                            </Box>
                        ) : lastRun ? (
                            <Text fz='sm' c={lastRun.status === 'failed' ? 'red' : 'dimmed'}>
                                {lastRun.status === 'failed'
                                    ? `Last backup failed: ${lastRun.error ?? 'unknown error'}`
                                    : `Last backup: ${new Date(lastRun.finishedAt ?? lastRun.startedAt).toLocaleString()} — ` +
                                      `${lastRun.chatsExported ?? 0} conversation(s), ${lastRun.attachmentsCopied ?? 0} ` +
                                      `attachment(s) (${fmtBytes(lastRun.bytesCopied)})`}
                            </Text>
                        ) : (
                            <Text fz='sm' c='dimmed'>No backups yet.</Text>
                        )}
                    </Box>
                </Box>
            ) : null}
        </Box>
    );
};

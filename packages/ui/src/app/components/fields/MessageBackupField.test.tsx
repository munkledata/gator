import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderWithProviders, screen, userEvent, cleanup, waitFor } from '../../../test/testUtils';

// Shared invoke stub; per-channel behavior tweaked via these mutables.
let statusResult: any = { running: false, nextDueAt: null, runs: [] };
let runNowResult: any = { started: true, alreadyRunning: false };
let runNowShouldThrow = false;
let testShouldThrow = false;
let pickedFolder: string | null = '/Volumes/Backups';

vi.mock('lib/apiClient', () => ({
    invoke: vi.fn((channel: string) => {
        if (channel === 'message-backup-status') return Promise.resolve(statusResult);
        if (channel === 'message-backup-run-now') {
            return runNowShouldThrow
                ? Promise.reject(new Error('Backup destination is not configured'))
                : Promise.resolve(runNowResult);
        }
        if (channel === 'message-backup-test-connection') {
            return testShouldThrow
                ? Promise.reject(new Error('Could not connect to smb://nas/backups'))
                : Promise.resolve({ ok: true, root: '/Volumes/backups' });
        }
        if (channel === 'pick-folder') return Promise.resolve({ path: pickedFolder });
        return Promise.resolve(undefined); // set-config
    }),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock('../../utils/ToastUtils', () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke, onEvent } from 'lib/apiClient';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { MessageBackupField } from './MessageBackupField';

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    statusResult = { running: false, nextDueAt: null, runs: [] };
    runNowResult = { started: true, alreadyRunning: false };
    runNowShouldThrow = false;
    testShouldThrow = false;
    pickedFolder = '/Volumes/Backups';
});

const enabledState = { config: { message_backup_enabled: true } };
const enabledSmbState = { config: { message_backup_enabled: true, message_backup_destination_type: 'smb' } };

describe('MessageBackupField', () => {
    test('collapsed when disabled; enabling saves the config flag', async () => {
        renderWithProviders(<MessageBackupField />);

        expect(screen.queryByRole('button', { name: 'Back up now' })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('switch', { name: /back up messages/i }));
        expect(invoke).toHaveBeenCalledWith('set-config', { message_backup_enabled: true });
    });

    test('folder mode: Browse… saves the picked folder', async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('button', { name: 'Browse…' }));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('set-config', { message_backup_folder_path: '/Volumes/Backups' })
        );
    });

    test('smb mode: address/username save on blur; password saves only when typed', async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledSmbState });

        const addr = screen.getByPlaceholderText('smb://server/share');
        await userEvent.type(addr, ' smb://nas/backups ');
        await userEvent.tab();
        expect(invoke).toHaveBeenCalledWith('set-config', { message_backup_smb_url: 'smb://nas/backups' });

        const password = screen.getByPlaceholderText('••••••••');
        // Blur with an empty password → the saved one is kept (no set-config call).
        await userEvent.click(password);
        await userEvent.tab();
        expect(invoke).not.toHaveBeenCalledWith('set-config', expect.objectContaining({ message_backup_smb_password: '' }));

        await userEvent.type(password, 'hunter2');
        await userEvent.tab();
        expect(invoke).toHaveBeenCalledWith('set-config', { message_backup_smb_password: 'hunter2' });
    });

    test('interval select persists the chosen schedule', async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('textbox', { name: 'Back up every' }));
        await userEvent.click(await screen.findByRole('option', { name: 'Week' }));

        expect(invoke).toHaveBeenCalledWith('set-config', { message_backup_interval: 'weekly' });
    });

    test('Back up now starts a run and shows progress state', async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('button', { name: 'Back up now' }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Backup started' }))
        );
        expect(await screen.findByText(/Backing up…/)).toBeInTheDocument();
    });

    test('Back up now while already running shows an error toast', async () => {
        runNowResult = { started: false, alreadyRunning: true };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('button', { name: 'Back up now' }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: 'A backup is already running' })
            )
        );
    });

    test('Back up now shows the rejection error when the run fails to start', async () => {
        runNowShouldThrow = true;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('button', { name: 'Back up now' }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: 'Backup destination is not configured' })
            )
        );
        // The catch branch is distinct from the alreadyRunning path…
        expect(showErrorToast).not.toHaveBeenCalledWith(
            expect.objectContaining({ description: 'A backup is already running' })
        );
        // …and it must not report success or flip into the running state.
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
    });

    test('test connection success and failure toasts', async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining('/Volumes/backups') })
            )
        );

        testShouldThrow = true;
        await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining('Could not connect') })
            )
        );
    });

    test('shows the last run summary from status', async () => {
        statusResult = {
            running: false,
            nextDueAt: 123,
            runs: [
                {
                    status: 'success',
                    startedAt: 1700000000000,
                    finishedAt: 1700000100000,
                    chatsExported: 3,
                    attachmentsCopied: 12,
                    bytesCopied: 2.3 * 1024 * 1024 * 1024
                }
            ]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByText(/Last backup:.*3 conversation\(s\), 12 attachment\(s\) \(2\.3 GB\)/)).toBeInTheDocument();
    });

    test('shows a failed last run with its error', async () => {
        statusResult = {
            running: false,
            nextDueAt: null,
            runs: [{ status: 'failed', startedAt: 1700000000000, error: 'mount failed' }]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByText(/Last backup failed: mount failed/)).toBeInTheDocument();
    });

    test('subscribes to live status events when enabled', () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        expect(onEvent).toHaveBeenCalledWith('message-backup-status', expect.any(Function));
    });
});

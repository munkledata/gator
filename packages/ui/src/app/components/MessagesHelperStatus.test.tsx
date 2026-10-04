import { PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE, type PrivateApiStatus } from '@bluebubbles/admin-contract';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { act, cleanup, renderWithProviders, screen, userEvent, within } from '../../test/testUtils';

const { getPrivateApiStatus } = vi.hoisted(() => ({
    getPrivateApiStatus: vi.fn<() => Promise<PrivateApiStatus>>()
}));

vi.mock('lib/adminContractClient', () => ({
    adminContractClient: { getPrivateApiStatus }
}));

import { MessagesHelperStatus } from './MessagesHelperStatus';

type HelperState = NonNullable<PrivateApiStatus['messages_helper']>['state'];
const snapshot = (state: HelperState): PrivateApiStatus => ({
    ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    messages_helper: { state }
});

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(accept => { resolve = accept; });
    return { promise, resolve };
};

beforeEach(() => {
    getPrivateApiStatus.mockReset();
    getPrivateApiStatus.mockResolvedValue(snapshot('authenticated'));
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe('MessagesHelperStatus', () => {
    test.each([
        ['authenticated', 'Connected', 'running and has authenticated'],
        ['waiting_for_authentication', 'Waiting for connection', 'waiting for the Messages helper'],
        ['not_listening', 'Not listening', 'not accepting a helper connection'],
        ['unavailable', 'Unavailable', 'no verified Messages helper available']
    ] as const)('reports %s independently of retired legacy status', async (state, label, explanation) => {
        getPrivateApiStatus.mockResolvedValue(snapshot(state));
        renderWithProviders(<MessagesHelperStatus />);

        const region = screen.getByRole('region', { name: 'Messages Helper' });
        expect(await within(region).findByText(label)).toBeInTheDocument();
        expect(within(region).getByRole('status')).toHaveTextContent(explanation);
        expect(region).toHaveAttribute('aria-busy', 'false');
        expect(region).toHaveTextContent('The legacy Private API switches do not control this helper.');
    });

    test('reports unknown for older servers without the current helper field', async () => {
        getPrivateApiStatus.mockResolvedValue(PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE);
        renderWithProviders(<MessagesHelperStatus />);

        expect(await screen.findByText('Unknown')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('does not report the current Messages helper status');
        expect(screen.queryByText('Connected')).not.toBeInTheDocument();
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
    });

    test('keyboard refresh removes a stale connection and reports the latest disconnected state', async () => {
        const next = deferred<PrivateApiStatus>();
        getPrivateApiStatus.mockResolvedValueOnce(snapshot('authenticated')).mockReturnValueOnce(next.promise);
        renderWithProviders(<MessagesHelperStatus />);
        expect(await screen.findByText('Connected')).toBeInTheDocument();

        const button = screen.getByRole('button', { name: 'Refresh Messages helper status' });
        button.focus();
        await userEvent.keyboard('{Enter}');

        const region = screen.getByRole('region', { name: 'Messages Helper' });
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute('aria-busy', 'true');
        expect(screen.queryByText('Connected')).not.toBeInTheDocument();
        expect(screen.getByText('Checking…')).toBeInTheDocument();

        await act(async () => { next.resolve(snapshot('waiting_for_authentication')); });
        expect(await screen.findByText('Waiting for connection')).toBeInTheDocument();
        expect(region).toHaveFocus();
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);
    });

    test('failed refresh removes a prior success, contains raw errors, and allows recovery', async () => {
        const privateError = 'PRIVATE_HELPER_STATUS_CANARY /Users/private/helper.sock token=secret';
        getPrivateApiStatus
            .mockResolvedValueOnce(snapshot('authenticated'))
            .mockRejectedValueOnce(new Error(privateError))
            .mockResolvedValueOnce(snapshot('authenticated'));
        renderWithProviders(<MessagesHelperStatus />);
        expect(await screen.findByText('Connected')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: 'Refresh Messages helper status' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the Messages helper.');
        expect(screen.getByText('Unknown')).toBeInTheDocument();
        expect(screen.queryByText('Connected')).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(privateError);

        await userEvent.click(screen.getByRole('button', { name: 'Refresh Messages helper status' }));
        expect(await screen.findByText('Connected')).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    test('an overdue response becomes unknown and cannot later overwrite the timeout', async () => {
        vi.useFakeTimers();
        const pending = deferred<PrivateApiStatus>();
        getPrivateApiStatus.mockReturnValueOnce(pending.promise);
        renderWithProviders(<MessagesHelperStatus />);
        expect(screen.getByText('Checking…')).toBeInTheDocument();

        await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
        expect(screen.getByRole('alert')).toHaveTextContent('Could not check the Messages helper.');
        expect(screen.getByText('Unknown')).toBeInTheDocument();

        await act(async () => { pending.resolve(snapshot('authenticated')); });
        expect(screen.queryByText('Connected')).not.toBeInTheDocument();
        expect(screen.getByText('Unknown')).toBeInTheDocument();
    });

    test('automatic refresh updates the connection without stealing focus and clears failed success', async () => {
        vi.useFakeTimers();
        const next = deferred<PrivateApiStatus>();
        getPrivateApiStatus
            .mockResolvedValueOnce(snapshot('authenticated'))
            .mockReturnValueOnce(next.promise)
            .mockRejectedValueOnce(new Error('PRIVATE_AUTOMATIC_FAILURE'))
            .mockResolvedValueOnce(snapshot('authenticated'));
        renderWithProviders(<MessagesHelperStatus />);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const button = screen.getByRole('button', { name: 'Refresh Messages helper status' });
        button.focus();

        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);
        expect(screen.getByText('Connected')).toBeInTheDocument();
        expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
        expect(button).toHaveFocus();
        await act(async () => { next.resolve(snapshot('waiting_for_authentication')); });
        expect(screen.getByText('Waiting for connection')).toBeInTheDocument();
        expect(button).toHaveFocus();

        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(screen.getByRole('alert')).toHaveTextContent('Could not check the Messages helper.');
        expect(screen.queryByText('Waiting for connection')).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent('PRIVATE_AUTOMATIC_FAILURE');
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(screen.getByText('Connected')).toBeInTheDocument();
        expect(button).toHaveFocus();
    });
});

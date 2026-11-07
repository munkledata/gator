import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, renderWithProviders, screen } from '../../test/testUtils';

// The real save listener runs; its POST never answers, so a started save stays pending.
vi.mock('lib/apiClient', () => ({
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn(() => new Promise(() => undefined)) }
}));

import { configItem, type ConfigKey } from '../configContract';
import { useAppDispatch } from '../hooks';
import { setConfig } from '../slices/ConfigSlice';
import { useConfigSaveState } from './UseConfigSaveState';

const KEYS = ['tlsPort', 'tlsDomain'] as const satisfies readonly ConfigKey[];

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
});

const Probe = ({ onClick }: { onClick?: (pendingNow: boolean, pendingAsRendered: boolean) => void }) => {
    const dispatch = useAppDispatch();
    const save = useConfigSaveState(KEYS);
    return (
        <>
            <output aria-label="state">
                {JSON.stringify({
                    pending: save.pending,
                    failed: save.failed,
                    confirmed: save.confirmed,
                    portSaving: save.saving('tlsPort'),
                    domainSaving: save.saving('tlsDomain')
                })}
            </output>
            <button
                type="button"
                onClick={() => {
                    dispatch(setConfig(configItem('tlsPort', 1443)));
                    onClick?.(save.pendingNow(), save.pending);
                }}
            >
                Save the port
            </button>
        </>
    );
};

const shownState = () => JSON.parse(screen.getByRole('status', { name: 'state' }).textContent ?? '{}');

describe('useConfigSaveState', () => {
    test("reports pending, failed and confirmed for the widget's own keys only", () => {
        renderWithProviders(<Probe />, {
            preloadedState: {
                configMutations: {
                    tlsPort: { status: 'failed', error: null },
                    tlsDomain: { status: 'confirmed', error: null },
                    messageBackupEnabled: { status: 'pending', error: null }
                }
            }
        });
        expect(shownState()).toEqual({
            pending: false,
            failed: true,
            confirmed: true,
            portSaving: false,
            domainSaving: false
        });
    });

    test('saving(key) and pending follow a save, and pendingNow sees it in the same event', () => {
        const onClick = vi.fn();
        renderWithProviders(<Probe onClick={onClick} />);
        expect(shownState()).toMatchObject({ pending: false, portSaving: false });

        act(() => { fireEvent.click(screen.getByRole('button', { name: 'Save the port' })); });
        // In the handler the render still said "not saving"; the store already did.
        expect(onClick).toHaveBeenCalledExactlyOnceWith(true, false);
        expect(shownState()).toMatchObject({ pending: true, portSaving: true, domainSaving: false });
    });
});

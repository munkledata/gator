import type { ActivateLanResult, ConfigAuthority } from '@bluebubbles/admin-contract';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { BOOTSTRAP_RESOURCE_TIMEOUT_MS } from '../bootstrap';
import type { ConfigItem } from '../configContract';
import { createAwaitableConfigAuthorityReread } from '../configPersistence';
import { setConfigBulk } from '../slices/ConfigSlice';
import type { AppDispatch, RootState } from '../store';
import {
    activateLan,
    activateZrokProfile,
    updateConfig,
    ZrokActivationError,
    type ZrokStatus
} from '../utils/IpcUtils';

const PROXY_SELECTION_CONFIRMATION_ERROR =
    'The server did not confirm the requested connection mode';

type ProxyConfigExpectation = Readonly<{
    proxy_service: string;
    server_address?: string;
    tunnel_provider?: 'zrok' | 'lan' | 'none';
}>;

type StartingConfigAuthority =
    | {
        readonly mode: 'legacy';
        readonly revision: number;
    }
    | {
        readonly mode: 'versioned';
        readonly authority: Readonly<ConfigAuthority>;
    };

type ProxyThunk<Result> = ThunkAction<Promise<Result>, RootState, undefined, UnknownAction>;

const confirmationError = (): Error => new Error(PROXY_SELECTION_CONFIRMATION_ERROR);

const captureStartingAuthority = (state: RootState): StartingConfigAuthority => {
    const mode = state.bootstrap.configAuthorityMode ?? 'unknown';
    const authority = state.bootstrap.configAuthority;
    if (mode === 'versioned') {
        if (!authority || state.bootstrap.configLegacyCompatibilityConfirmed === true) {
            throw confirmationError();
        }
        return {
            mode: 'versioned',
            authority: { ...authority }
        };
    }
    if (
        mode === 'legacy' &&
        authority === undefined &&
        state.bootstrap.configLegacyCompatibilityConfirmed === true &&
        state.bootstrap.configAuthorityRereadInFlight !== true
    ) {
        return {
            mode: 'legacy',
            revision: state.bootstrap.configRevision ?? 0
        };
    }
    throw confirmationError();
};

const hasExpectedProxyConfig = (
    state: RootState,
    expected: ProxyConfigExpectation
): boolean =>
    state.config.proxy_service === expected.proxy_service &&
    (
        expected.server_address === undefined ||
        state.config.server_address === expected.server_address
    ) &&
    (
        expected.tunnel_provider === undefined ||
        state.config.tunnel_provider === expected.tunnel_provider
    );

const hasAdvancedVersionedProxyConfig = (
    state: RootState,
    starting: StartingConfigAuthority,
    expected: ProxyConfigExpectation
): boolean => {
    const current = state.bootstrap.configAuthority;
    if (
        state.bootstrap.configAuthorityMode !== 'versioned' ||
        !current ||
        state.bootstrap.configLegacyCompatibilityConfirmed === true ||
        !hasExpectedProxyConfig(state, expected)
    ) return false;
    if (starting.mode === 'legacy') return true;
    return current.generation !== starting.authority.generation ||
        current.revision > starting.authority.revision;
};

const withProxyAuthorityDeadline = async <Result>(
    startWork: () => Promise<Result>
): Promise<Result> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(confirmationError()),
            BOOTSTRAP_RESOURCE_TIMEOUT_MS
        );
    });
    try {
        return await Promise.race([startWork(), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

const legacyMirrorItems = (expected: ProxyConfigExpectation): ConfigItem[] => {
    const items: ConfigItem[] = [
        { name: 'proxy_service', value: expected.proxy_service, saveToDb: false }
    ];
    if (expected.server_address !== undefined) {
        items.push({ name: 'server_address', value: expected.server_address, saveToDb: false });
    }
    if (expected.tunnel_provider !== undefined) {
        items.push({ name: 'tunnel_provider', value: expected.tunnel_provider, saveToDb: false });
    }
    return items;
};

const confirmProxyConfigAuthority = async (
    dispatch: AppDispatch,
    getState: () => RootState,
    starting: StartingConfigAuthority,
    expected: ProxyConfigExpectation
): Promise<void> => {
    const stateAfterResponse = getState();
    if (
        starting.mode === 'versioned' &&
        stateAfterResponse.bootstrap.configAuthorityMode !== 'versioned'
    ) throw confirmationError();

    if (stateAfterResponse.bootstrap.configAuthorityMode === 'versioned') {
        if (hasAdvancedVersionedProxyConfig(stateAfterResponse, starting, expected)) return;

        const reread = createAwaitableConfigAuthorityReread({ reason: 'commit' });
        try {
            await withProxyAuthorityDeadline(() => {
                dispatch(reread.action);
                return reread.completion;
            });
        } catch {
            if (hasAdvancedVersionedProxyConfig(getState(), starting, expected)) return;
            throw confirmationError();
        }
        if (!hasAdvancedVersionedProxyConfig(getState(), starting, expected)) {
            throw confirmationError();
        }
        return;
    }

    if (
        starting.mode !== 'legacy' ||
        stateAfterResponse.bootstrap.configAuthorityMode !== 'legacy' ||
        stateAfterResponse.bootstrap.configAuthority !== undefined ||
        stateAfterResponse.bootstrap.configLegacyCompatibilityConfirmed !== true ||
        stateAfterResponse.bootstrap.configAuthorityRereadInFlight === true
    ) throw confirmationError();

    const currentRevision = stateAfterResponse.bootstrap.configRevision ?? 0;
    if (currentRevision !== starting.revision) {
        if (hasExpectedProxyConfig(stateAfterResponse, expected)) return;
        throw confirmationError();
    }

    dispatch(setConfigBulk(legacyMirrorItems(expected)));
    const mirrored = getState();
    if (
        mirrored.bootstrap.configAuthorityMode !== 'legacy' ||
        mirrored.bootstrap.configAuthority !== undefined ||
        mirrored.bootstrap.configLegacyCompatibilityConfirmed !== true ||
        !hasExpectedProxyConfig(mirrored, expected)
    ) throw confirmationError();
};

const isConfirmedDynamicDnsSelection = (value: unknown, requestedAddress: string): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    try {
        const record = value as Record<PropertyKey, unknown>;
        const proxyService = Reflect.getOwnPropertyDescriptor(record, 'proxy_service');
        const serverAddress = Reflect.getOwnPropertyDescriptor(record, 'server_address');
        return Boolean(
            proxyService &&
            Object.hasOwn(proxyService, 'value') &&
            proxyService.value === 'Dynamic DNS' &&
            serverAddress &&
            Object.hasOwn(serverAddress, 'value') &&
            serverAddress.value === requestedAddress
        );
    } catch {
        return false;
    }
};

export const selectLanProxy = (): ProxyThunk<ActivateLanResult> => async (dispatch, getState) => {
    const starting = captureStartingAuthority(getState());
    const result = await activateLan();
    await confirmProxyConfigAuthority(dispatch, getState, starting, {
        proxy_service: result.proxyService,
        server_address: result.serverAddress,
        tunnel_provider: result.tunnelProvider
    });
    return result;
};

export const selectDynamicDnsProxy = (
    address: string
): ProxyThunk<void> => async (dispatch, getState) => {
    const starting = captureStartingAuthority(getState());
    const confirmed = await updateConfig({
        proxy_service: 'Dynamic DNS',
        server_address: address
    });
    if (!isConfirmedDynamicDnsSelection(confirmed, address)) throw confirmationError();
    await confirmProxyConfigAuthority(dispatch, getState, starting, {
        proxy_service: 'Dynamic DNS',
        server_address: address
    });
};

export const selectZrokProxy = (): ProxyThunk<ZrokStatus> => async (dispatch, getState) => {
    let starting: StartingConfigAuthority;
    try {
        starting = captureStartingAuthority(getState());
    } catch {
        throw new ZrokActivationError('selection_failed');
    }
    return await activateZrokProfile(() =>
        confirmProxyConfigAuthority(dispatch, getState, starting, {
            proxy_service: 'Zrok',
            tunnel_provider: 'zrok'
        })
    );
};

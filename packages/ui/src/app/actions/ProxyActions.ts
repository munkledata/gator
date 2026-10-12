import type { ActivateLanResult, ConfigAuthority } from '@bluebubbles/admin-contract';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { BOOTSTRAP_RESOURCE_TIMEOUT_MS } from '../bootstrap';
import { createAwaitableConfigAuthorityReread } from '../configPersistence';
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

type ProxyThunk<Result> = ThunkAction<Promise<Result>, RootState, undefined, UnknownAction>;

const confirmationError = (): Error => new Error(PROXY_SELECTION_CONFIRMATION_ERROR);

const captureStartingAuthority = (state: RootState): Readonly<ConfigAuthority> => {
    const authority = state.bootstrap.configAuthority;
    if (state.bootstrap.configAuthorityMode !== 'versioned' || !authority) {
        throw confirmationError();
    }
    return { ...authority };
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
    starting: Readonly<ConfigAuthority>,
    expected: ProxyConfigExpectation
): boolean => {
    const current = state.bootstrap.configAuthority;
    if (
        state.bootstrap.configAuthorityMode !== 'versioned' ||
        !current ||
        !hasExpectedProxyConfig(state, expected)
    ) return false;
    return current.generation !== starting.generation ||
        current.revision > starting.revision;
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

const confirmProxyConfigAuthority = async (
    dispatch: AppDispatch,
    getState: () => RootState,
    starting: Readonly<ConfigAuthority>,
    expected: ProxyConfigExpectation
): Promise<void> => {
    const stateAfterResponse = getState();
    if (stateAfterResponse.bootstrap.configAuthorityMode !== 'versioned') throw confirmationError();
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
    let starting: Readonly<ConfigAuthority>;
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

import type { ActivateLanResult } from '@bluebubbles/admin-contract';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { confirmConfigCommit } from '../configPersistence';
import type { AppDispatch, RootState } from '../store';
import {
    activateLan,
    activateZrokProfile,
    updateConfig,
    type ZrokStatus
} from '../utils/IpcUtils';

const PROXY_SELECTION_CONFIRMATION_ERROR =
    'The server did not confirm the requested connection mode';

type ProxyConfigExpectation = Readonly<{
    proxyService: string;
    serverAddress?: string;
    tunnelProvider?: 'zrok' | 'lan' | 'none';
}>;

type ProxyThunk<Result> = ThunkAction<Promise<Result>, RootState, undefined, UnknownAction>;

const confirmationError = (): Error => new Error(PROXY_SELECTION_CONFIRMATION_ERROR);

const hasExpectedProxyConfig = (
    config: RootState['config'],
    expected: ProxyConfigExpectation
): boolean =>
    config.proxyService === expected.proxyService &&
    (
        expected.serverAddress === undefined ||
        config.serverAddress === expected.serverAddress
    ) &&
    (
        expected.tunnelProvider === undefined ||
        config.tunnelProvider === expected.tunnelProvider
    );

/** The POST answers carry no config revision: read the config back and check it shows the new mode. */
const confirmProxyConfig = async (
    dispatch: AppDispatch,
    getState: () => RootState,
    expected: ProxyConfigExpectation
): Promise<void> => {
    const landed = await confirmConfigCommit(dispatch, getState, config => hasExpectedProxyConfig(config, expected));
    if (!landed) throw confirmationError();
};

export const selectLanProxy = (): ProxyThunk<ActivateLanResult> => async (dispatch, getState) => {
    const result = await activateLan();
    await confirmProxyConfig(dispatch, getState, {
        proxyService: result.proxyService,
        serverAddress: result.serverAddress,
        tunnelProvider: result.tunnelProvider
    });
    return result;
};

export const selectDynamicDnsProxy = (
    address: string
): ProxyThunk<void> => async (dispatch, getState) => {
    await updateConfig({
        proxyService: 'Dynamic DNS',
        serverAddress: address
    });
    await confirmProxyConfig(dispatch, getState, {
        proxyService: 'Dynamic DNS',
        serverAddress: address
    });
};

export const selectZrokProxy = (): ProxyThunk<ZrokStatus> => async (dispatch, getState) =>
    await activateZrokProfile(() =>
        confirmProxyConfig(dispatch, getState, {
            proxyService: 'Zrok',
            tunnelProvider: 'zrok'
        })
    );

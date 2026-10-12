import { invoke } from 'lib/apiClient';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { confirmConfigCommit } from '../configPersistence';
import type { RootState } from '../store';
import { updateConfig } from '../utils/IpcUtils';

const SETUP_STATE_CONFIRMATION_ERROR = 'The server did not confirm the requested setup state';

/**
 * Persist setup intent, then make an exact server snapshot the navigation authority. A normally
 * delivered config event already does that work. If the event is lost, one bounded reread closes
 * the response/event gap without treating the POST response itself as global config authority.
 */
export const toggleTutorialCompleted = (
    toggle: boolean
): ThunkAction<Promise<void>, RootState, unknown, UnknownAction> => async (dispatch, getState) => {
    const requestedState = toggle ? 'complete' : 'required';
    const requestState = getState();
    const requestAuthority = requestState.bootstrap.configAuthority
        ? { ...requestState.bootstrap.configAuthority }
        : undefined;

    try {
        // Both mounted callers are behind the bootstrap gate, which opens only after a versioned
        // config snapshot. An impossible early dispatch must fail before persistence.
        if (
            requestState.bootstrap.configAuthorityMode !== 'versioned' ||
            !requestAuthority
        ) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);

        const confirmed = await updateConfig({ setup_state: requestedState });
        if (
            !Object.hasOwn(confirmed, 'setup_state') ||
            confirmed.setup_state !== requestedState
        ) {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }

        // The POST acknowledges only its requested field, so confirm it from the accepted config.
        const landed = await confirmConfigCommit(
            dispatch,
            getState,
            requestAuthority,
            config => config.setup_state === requestedState
        );
        if (!landed) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
    } catch {
        throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
    }
};

/** Rejects on reset failure; a successful reset may replace this process before settling. */
export const resetApp = async (): Promise<void> => {
    await invoke('reset-app');
};

/** Rejects on incomplete erasure; success destroys this renderer and quits Gator. */
export const eraseAllLocalData = async (): Promise<void> => {
    await invoke('erase-all-local-data');
};

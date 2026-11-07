import { invoke } from 'lib/apiClient';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { confirmConfigCommit } from '../configPersistence';
import type { RootState } from '../store';
import { updateConfig } from '../utils/IpcUtils';

const SETUP_STATE_CONFIRMATION_ERROR = 'The server did not confirm the requested setup state';

/**
 * Save the setup state, then read the config back: the POST answer carries no config revision, so
 * the dashboard leaves or reopens setup only once the server's own snapshot shows the new state.
 */
export const toggleTutorialCompleted = (
    toggle: boolean
): ThunkAction<Promise<void>, RootState, unknown, UnknownAction> => async (dispatch, getState) => {
    const requestedState = toggle ? 'complete' : 'required';
    try {
        await updateConfig({ setupState: requestedState });
    } catch {
        throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
    }
    const landed = await confirmConfigCommit(dispatch, getState, config => config.setupState === requestedState);
    if (!landed) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
};

/** Rejects on reset failure; a successful reset may replace this process before settling. */
export const resetApp = async (): Promise<void> => {
    await invoke('reset-app');
};

/** Rejects on incomplete erasure; success destroys this renderer and quits Gator. */
export const eraseAllLocalData = async (): Promise<void> => {
    await invoke('erase-all-local-data');
};

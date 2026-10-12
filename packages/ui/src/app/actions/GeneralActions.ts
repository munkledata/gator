import { invoke } from 'lib/apiClient';
import type { ConfigAuthority } from '@bluebubbles/admin-contract';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { BOOTSTRAP_RESOURCE_TIMEOUT_MS } from '../bootstrap';
import { createAwaitableConfigAuthorityReread } from '../configPersistence';
import type { RootState } from '../store';
import { updateConfig } from '../utils/IpcUtils';

const SETUP_STATE_CONFIRMATION_ERROR = 'The server did not confirm the requested setup state';

const withSetupStateDeadline = async <T>(startWork: () => Promise<T>): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new Error(SETUP_STATE_CONFIRMATION_ERROR)),
            BOOTSTRAP_RESOURCE_TIMEOUT_MS
        );
    });

    try {
        return await Promise.race([startWork(), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

const hasAdvancedVersionedSetupState = (
    state: RootState,
    startingAuthority: ConfigAuthority,
    requestedState: 'complete' | 'required'
): boolean => {
    const currentAuthority = state.bootstrap.configAuthority;
    if (
        state.bootstrap.configAuthorityMode !== 'versioned' ||
        !currentAuthority ||
        state.config.setup_state !== requestedState
    ) return false;
    return currentAuthority.generation !== startingAuthority.generation ||
        currentAuthority.revision > startingAuthority.revision;
};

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

        const stateAfterConfirmation = getState();
        if (stateAfterConfirmation.bootstrap.configAuthorityMode !== 'versioned') {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }

        // A matching event from this request window is already complete boot-scoped authority.
        if (hasAdvancedVersionedSetupState(
            stateAfterConfirmation,
            requestAuthority,
            requestedState
        )) return;

        // The POST acknowledges only its requested field. One logical coordinator reread
        // closes a lost-event gap without duplicating its generation and stale-read policy.
        const reread = createAwaitableConfigAuthorityReread({ reason: 'commit' });
        try {
            await withSetupStateDeadline(() => {
                dispatch(reread.action);
                return reread.completion;
            });
        } catch {
            if (hasAdvancedVersionedSetupState(
                getState(),
                requestAuthority,
                requestedState
            )) return;
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }
        if (!hasAdvancedVersionedSetupState(
            getState(),
            requestAuthority,
            requestedState
        )) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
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

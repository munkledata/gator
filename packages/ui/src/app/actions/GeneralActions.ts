import { invoke } from 'lib/apiClient';
import type { ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import {
    acceptLiveConfigSnapshot,
    BOOTSTRAP_RESOURCE_TIMEOUT_MS
} from '../bootstrap';
import { createAwaitableConfigAuthorityReread } from '../configPersistence';
import { parseLegacyConfigSnapshot } from '../configContract';
import type { RootState } from '../store';
import { getConfig, updateConfig } from '../utils/IpcUtils';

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

const getConfigWithDeadline = (): Promise<unknown> =>
    withSetupStateDeadline(() => getConfig());

const hasAdvancedVersionedSetupState = (
    state: RootState,
    startingAuthority: RootState['bootstrap']['configAuthority'],
    requestedState: 'complete' | 'required'
): boolean => {
    const currentAuthority = state.bootstrap.configAuthority;
    if (
        state.bootstrap.configAuthorityMode !== 'versioned' ||
        !currentAuthority ||
        state.config.setup_state !== requestedState
    ) return false;
    if (!startingAuthority) return true;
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
    const requestMode = requestState.bootstrap.configAuthorityMode ?? 'unknown';
    const requestRevision = requestState.bootstrap.configRevision ?? 0;
    const requestAuthority = requestState.bootstrap.configAuthority
        ? { ...requestState.bootstrap.configAuthority }
        : undefined;

    try {
        // Both mounted callers are behind the bootstrap gate. An impossible early dispatch must
        // fail before persistence rather than guessing whether an unversioned daemon is present.
        if (
            requestMode === 'unknown' ||
            (requestMode === 'versioned' && !requestAuthority) ||
            (
                requestMode === 'legacy' &&
                (
                    requestAuthority !== undefined ||
                    requestState.bootstrap.configLegacyCompatibilityConfirmed !== true ||
                    requestState.bootstrap.configAuthorityRereadInFlight === true
                )
            )
        ) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);

        const confirmed = await updateConfig({ setup_state: requestedState });
        if (
            !Object.hasOwn(confirmed, 'setup_state') ||
            confirmed.setup_state !== requestedState
        ) {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }

        const stateAfterConfirmation = getState();
        if (
            requestMode === 'versioned' &&
            stateAfterConfirmation.bootstrap.configAuthorityMode !== 'versioned'
        ) throw new Error(SETUP_STATE_CONFIRMATION_ERROR);

        if (stateAfterConfirmation.bootstrap.configAuthorityMode === 'versioned') {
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
            return;
        }

        // Legacy mode was established only by bootstrap's exact v2-route 404. Retain its existing
        // arrival revision and one bounded unversioned reread for that compatibility window alone.
        if (stateAfterConfirmation.bootstrap.configAuthorityMode !== 'legacy') {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }
        if (stateAfterConfirmation.bootstrap.configLegacyCompatibilityConfirmed !== true) {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }
        if (
            (stateAfterConfirmation.bootstrap.configRevision ?? 0) !== requestRevision &&
            stateAfterConfirmation.config.setup_state === requestedState
        ) return;

        const rereadRevision = stateAfterConfirmation.bootstrap.configRevision ?? 0;
        let snapshot: unknown;
        try {
            snapshot = await getConfigWithDeadline();
        } catch {
            const stateAfterFailedRead = getState();
            if (
                (stateAfterFailedRead.bootstrap.configRevision ?? 0) !== rereadRevision &&
                stateAfterFailedRead.config.setup_state === requestedState
            ) return;
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }
        const stateAfterRead = getState();

        // A valid event admitted while the GET was pending is newer client-side authority. Never
        // let this older read replace it; succeed only if that event established the requested
        // setup state.
        if ((stateAfterRead.bootstrap.configRevision ?? 0) !== rereadRevision) {
            if (stateAfterRead.config.setup_state === requestedState) return;
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }

        const parsed = parseLegacyConfigSnapshot(snapshot);
        if (parsed.values.setup_state !== requestedState) {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }

        dispatch(acceptLiveConfigSnapshot(snapshot));
        if (getState().config.setup_state !== requestedState) {
            throw new Error(SETUP_STATE_CONFIRMATION_ERROR);
        }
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

import { useCallback } from 'react';
import type { ConfigKey } from '../configContract';
import type { ConfigMutationState, ConfigMutationStatus } from '../slices/ConfigMutationSlice';
import { useAppSelector, useAppStore } from '../hooks';

const anyKey = (mutations: ConfigMutationState, keys: readonly ConfigKey[], status: ConfigMutationStatus): boolean =>
    keys.some(key => mutations[key]?.status === status);

/**
 * How a widget's own settings are saving (see configPersistence.ts), for an action that must wait
 * until they are saved. `pending`, `failed` and `confirmed`: some of `keys` is saving, or its last
 * save ended unsaved, or saved. `saving(key)`: that key is saving (its control is disabled meanwhile).
 * `pendingNow()` reads the store instead of the last render, so a handler also sees a save that
 * started earlier in the same event: the save listener marks its key pending while `setConfig` is
 * still being dispatched.
 */
export const useConfigSaveState = (keys: readonly ConfigKey[]) => {
    const store = useAppStore();
    const mutations = useAppSelector(state => state.configMutations);
    const pendingNow = useCallback(
        (): boolean => anyKey(store.getState().configMutations, keys, 'pending'),
        [store, keys]
    );
    return {
        pending: anyKey(mutations, keys, 'pending'),
        failed: anyKey(mutations, keys, 'failed'),
        confirmed: anyKey(mutations, keys, 'confirmed'),
        saving: (key: ConfigKey): boolean => mutations[key]?.status === 'pending',
        pendingNow
    };
};

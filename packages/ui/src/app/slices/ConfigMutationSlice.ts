import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { ConfigKey } from '../configContract';

export type ConfigMutationStatus = 'pending' | 'confirmed' | 'failed';

export interface ConfigMutationRecord {
    status: ConfigMutationStatus;
    error: string | null;
}

export type ConfigMutationState = Partial<Record<ConfigKey, ConfigMutationRecord>>;

const initialState: ConfigMutationState = {};

const ConfigMutationSlice = createSlice({
    name: 'configMutations',
    initialState,
    reducers: {
        configWriteStarted: (state, action: PayloadAction<ConfigKey[]>) => {
            for (const key of action.payload) state[key] = { status: 'pending', error: null };
        },
        configWriteConfirmed: (state, action: PayloadAction<ConfigKey[]>) => {
            for (const key of action.payload) state[key] = { status: 'confirmed', error: null };
        },
        configWriteFailed: (state, action: PayloadAction<ConfigKey[]>) => {
            for (const key of action.payload) {
                state[key] = {
                    status: 'failed',
                    error: 'The setting could not be confirmed. The previous confirmed value is shown.'
                };
            }
        }
    }
});

export const { configWriteStarted, configWriteConfirmed, configWriteFailed } =
    ConfigMutationSlice.actions;

export default ConfigMutationSlice.reducer;

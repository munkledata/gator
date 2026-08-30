import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import {
    isConfigKey,
    parseConfigItem,
    isConfigValue,
    isWriteOnlyConfigKey,
    type ConfigItem,
    type ConfigKey,
    type ConfigState,
    type ConfigValue
} from '../configContract';

export type { ConfigItem, ConfigKey, ConfigState, ConfigValue, ConfigValueMap } from '../configContract';

const initialState: ConfigState = {};

export interface ConfigRestoreItem {
    name: ConfigKey;
    value: ConfigValue | undefined;
    existed: boolean;
}

export const ConfigSlice = createSlice({
    name: 'config',
    initialState,
    reducers: {
        setConfig: (state, action: PayloadAction<ConfigItem>) => {
            const item = parseConfigItem(action.payload);
            if (!item) return;
            if (item.saveToDb === false && isWriteOnlyConfigKey(item.name)) return;
            if (state[item.name] === item.value) return;
            Object.assign(state, { [item.name]: item.value });
        },
        setConfigBulk: (state, action: PayloadAction<Array<ConfigItem>>) => {
            if (!Array.isArray(action.payload)) return;
            for (const candidate of action.payload as unknown[]) {
                const item = parseConfigItem(candidate);
                if (!item) continue;
                if (item.saveToDb === false && isWriteOnlyConfigKey(item.name)) continue;
                if (state[item.name] === item.value) continue;
                Object.assign(state, { [item.name]: item.value });
            }
        },
        /** Internal rollback used by the persistence listener after a confirmed failed write. */
        restoreConfigAfterFailure: (state, action: PayloadAction<Array<ConfigRestoreItem>>) => {
            if (!Array.isArray(action.payload)) return;
            for (const candidate of action.payload as unknown[]) {
                if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
                const item = candidate as ConfigRestoreItem;
                if (!isConfigKey(String(item.name)) || typeof item.existed !== 'boolean') continue;
                if (item.existed && !isConfigValue(item.name, item.value)) continue;
                if (item.existed) Object.assign(state, { [item.name]: item.value });
                else delete state[item.name];
            }
        },
        /** Remove successfully written secrets once the daemon has accepted them. */
        clearWriteOnlyConfig: (state, action: PayloadAction<ConfigKey[]>) => {
            if (!Array.isArray(action.payload)) return;
            for (const key of action.payload as unknown[]) {
                if (typeof key === 'string' && isConfigKey(key) && isWriteOnlyConfigKey(key)) {
                    delete state[key];
                }
            }
        }
    }
});

// Action creators are generated for each case reducer function
export const { clearWriteOnlyConfig, setConfig, setConfigBulk, restoreConfigAfterFailure } =
    ConfigSlice.actions;

export default ConfigSlice.reducer;

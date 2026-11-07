import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { ConfigAuthority } from '@bluebubbles/admin-contract';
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

/** One server config snapshot the dashboard accepted (configPersistence.ts applyConfigSnapshot). */
export interface ConfigSnapshotApplied {
    authority: ConfigAuthority;
    /** The read's number (nextConfigReadSeq), or null for a live config-snapshot event. */
    readSeq: number | null;
    /** The server's readable settings in this snapshot. */
    values: ConfigState;
    /** Settings whose save is still pending: they keep the value the owner chose. */
    keep: ConfigKey[];
    diagnostics: string[];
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
        /**
         * Show a server snapshot: every readable setting takes the server's value, or is removed when
         * the server has none, except the settings whose save is still pending.
         */
        configSnapshotApplied: (state, action: PayloadAction<ConfigSnapshotApplied>) => {
            const { values, keep } = action.payload;
            const kept = new Set<string>(keep);
            for (const key of Object.keys(state)) {
                if (isConfigKey(key) && !isWriteOnlyConfigKey(key) && !kept.has(key) && !Object.hasOwn(values, key)) {
                    delete state[key];
                }
            }
            for (const [key, value] of Object.entries(values)) {
                if (isConfigKey(key) && !isWriteOnlyConfigKey(key) && !kept.has(key) && isConfigValue(key, value)) {
                    Object.assign(state, { [key]: value });
                }
            }
        },
        /** Show these settings' given values, or remove the ones that do not exist. */
        showConfigValues: (state, action: PayloadAction<Array<ConfigRestoreItem>>) => {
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
export const { clearWriteOnlyConfig, configSnapshotApplied, setConfig, showConfigValues } =
    ConfigSlice.actions;

export default ConfigSlice.reducer;

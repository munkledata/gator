/**
 * The settings save pipeline, and the one way a server config snapshot reaches the dashboard.
 *
 * A setting change is one `setConfig` action. The reducer shows the chosen value at once, and the
 * listener below saves that one key: it marks the key pending (its control is disabled meanwhile, so
 * a second change to it cannot start), POSTs it and waits for the answer however long it takes. The
 * request cannot be cancelled once the desktop shell has it (it may be waiting behind the Mac's
 * native prompt), and the answer carries no config revision. After 15 s the "Waiting for a settings
 * change" box appears. When the POST settles, success or failure, the listener reads
 * /config/snapshot again and shows that; only then does the key stop being pending.
 *
 * Every snapshot (startup read, re-read, live event) goes through `applyConfigSnapshot`. Within one
 * daemon boot (generation) the daemon numbers its saved config changes, so only a higher revision is
 * applied. Revisions restart with every boot, so a snapshot from another boot is applied only from a
 * read sent after the last read applied; a live event from another boot only starts such a read.
 */
import { createAction, createListenerMiddleware, type Dispatch } from '@reduxjs/toolkit';
import type { ConfigSnapshotResult } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import type { BootstrapState } from './bootstrap';
import { updateConfig, type ConfigPatch } from './utils/IpcUtils';
import { withTimeout } from './utils/TimeoutUtils';
import {
    isWriteOnlyConfigKey,
    parseConfigItem,
    parseLegacyConfigSnapshot,
    summarizeQuarantinedConfigKeys,
    type ConfigItem,
    type ConfigKey,
    type ConfigState
} from './configContract';
import {
    configWriteConfirmed,
    configWriteFailed,
    configWriteStarted,
    type ConfigMutationState
} from './slices/ConfigMutationSlice';
import {
    clearWriteOnlyConfig,
    configSnapshotApplied,
    showConfigValues,
    setConfig,
    type ConfigRestoreItem
} from './slices/ConfigSlice';

/** After this long the "Waiting for a settings change" box appears. The save itself keeps waiting. */
export const CONFIG_WRITE_NOTICE_MS = 15_000;
/** A config read is a plain GET, so it may stop waiting; its late answer is then not used. */
export const CONFIG_REREAD_TIMEOUT_MS = 15_000;

/** Shows or hides the "Waiting for a settings change" box. */
export const configWriteSettlementChanged = createAction<boolean>('config/writeSettlementChanged');
/** A config re-read failed; the payload is its diagnostic for the Configuration startup check. */
export const configRereadFailed = createAction<string>('config/rereadFailed');

export interface ConfigSyncState {
    config: ConfigState;
    configMutations: ConfigMutationState;
    bootstrap: Pick<BootstrapState, 'configAuthority' | 'configAppliedRead' | 'configServerValues'>;
}

type GetConfigSyncState = () => ConfigSyncState;

class ConfigRereadTimeoutError extends Error {}

let lastConfigReadSeq = 0;

/** Number a config read as it is sent, so that of two reads from different boots the later one wins. */
export const nextConfigReadSeq = (): number => {
    lastConfigReadSeq += 1;
    return lastConfigReadSeq;
};

/**
 * Apply one snapshot from a read (`readSeq`) or a live event (`readSeq` null) if it is newer than the
 * one shown (see the module comment). Settings whose save is pending keep the chosen value, except
 * `settling`, the ones whose save has just ended. Returns the snapshot's diagnostics when it was
 * applied and null when it was not newer; throws when its config cannot be read (configContract.ts).
 */
export function applyConfigSnapshot(
    dispatch: Dispatch,
    getState: GetConfigSyncState,
    snapshot: ConfigSnapshotResult,
    readSeq: number | null,
    settling: readonly ConfigKey[] = []
): string[] | null {
    const { bootstrap, configMutations } = getState();
    const current = bootstrap.configAuthority;
    if (current) {
        const newer = current.generation === snapshot.authority.generation
            ? snapshot.authority.revision > current.revision
            : readSeq !== null && readSeq > (bootstrap.configAppliedRead ?? 0);
        if (!newer) return null;
    }
    const parsed = parseLegacyConfigSnapshot(snapshot.config);
    const diagnostics = parsed.quarantinedKeys.length > 0
        ? [summarizeQuarantinedConfigKeys(parsed.quarantinedKeys, readSeq === null ? 'config-snapshot' : undefined)]
        : [];
    const keep = (Object.keys(configMutations) as ConfigKey[]).filter(
        key => configMutations[key]?.status === 'pending' && !settling.includes(key)
    );
    dispatch(configSnapshotApplied({
        authority: { generation: snapshot.authority.generation, revision: snapshot.authority.revision },
        readSeq,
        values: parsed.values,
        keep,
        diagnostics
    }));
    return diagnostics;
}

/**
 * Read /config/snapshot and apply it. Returns false when the read failed or ran out of time; the
 * Configuration startup check then says so and its retry reads again.
 */
export async function rereadConfig(
    dispatch: Dispatch,
    getState: GetConfigSyncState,
    settling: readonly ConfigKey[] = []
): Promise<boolean> {
    const readSeq = nextConfigReadSeq();
    try {
        const snapshot = await withTimeout(
            adminContractClient.getConfigSnapshot(),
            CONFIG_REREAD_TIMEOUT_MS,
            new ConfigRereadTimeoutError()
        );
        applyConfigSnapshot(dispatch, getState, snapshot, readSeq, settling);
        return true;
    } catch (error) {
        dispatch(configRereadFailed(
            error instanceof ConfigRereadTimeoutError
                ? 'startup.config.authority_reread_timed_out'
                : 'startup.config.authority_reread_failed'
        ));
        return false;
    }
}

/**
 * For the saves that do not go through `setConfig` (setup state, connection mode): once the save's
 * POST has succeeded, read the config back and check that the server shows the change. If the read
 * fails, a change a live event has already shown still counts.
 */
export async function confirmConfigCommit(
    dispatch: Dispatch,
    getState: GetConfigSyncState,
    matches: (config: ConfigState) => boolean
): Promise<boolean> {
    await rereadConfig(dispatch, getState);
    const server = getState().bootstrap.configServerValues;
    return server !== undefined && matches(server);
}

/**
 * Show how a save ended. It is saved when the server said yes. Without a yes it is saved only when the
 * re-read shows the chosen value and that value differs from the one shown before this save: then the
 * save went through and only its answer was lost. A refused re-save of the value already shown (a
 * field whose last save failed saves again when it is left, and the owner declines the Mac's prompt)
 * is not saved. The server never shows a secret, so for a secret only its yes counts. The setting then
 * shows the server's value, except that a save the server accepted keeps the chosen value when the
 * re-read failed. A staged secret is forgotten either way.
 */
function settleConfigWrite(
    dispatch: Dispatch,
    state: ConfigSyncState,
    item: ConfigItem,
    shownBefore: ConfigRestoreItem,
    saved: boolean,
    reread: boolean
): void {
    const key = item.name;
    if (isWriteOnlyConfigKey(key)) {
        dispatch(clearWriteOnlyConfig([key]));
        dispatch(saved ? configWriteConfirmed([key]) : configWriteFailed([key]));
        return;
    }
    const server = state.bootstrap.configServerValues;
    // Before the first snapshot (only in tests) the last confirmed value is the one shown before this save.
    const serverValue: ConfigRestoreItem = server
        ? { name: key, value: server[key], existed: Object.hasOwn(server, key) }
        : shownBefore;
    const changedByThisSave = !(shownBefore.existed && Object.is(shownBefore.value, item.value));
    const landed =
        saved ||
        (reread && changedByThisSave && serverValue.existed && Object.is(serverValue.value, item.value));
    if (!landed || (reread && server)) dispatch(showConfigValues([serverValue]));
    dispatch(landed ? configWriteConfirmed([key]) : configWriteFailed([key]));
}

/** Saves every setting change; see the module comment. */
export function createConfigPersistenceListener() {
    const listener = createListenerMiddleware();
    let overdueWrites = 0;

    listener.startListening({
        actionCreator: setConfig,
        effect: async (action, listenerApi) => {
            const item = parseConfigItem(action.payload);
            if (!item || item.saveToDb === false) return;
            const key = item.name;
            const getState = (): ConfigSyncState => listenerApi.getState() as ConfigSyncState;
            // Redux allows getOriginalState() only before the first await.
            const before = listenerApi.getOriginalState() as ConfigSyncState;
            const shownBefore: ConfigRestoreItem = {
                name: key,
                value: before.config[key],
                existed: Object.hasOwn(before.config, key)
            };
            if (before.configMutations[key]?.status === 'pending') {
                // Its control is disabled while it saves, so only a stray dispatch gets here. Undo it
                // instead of sending a second write for the same setting.
                listenerApi.dispatch(showConfigValues([shownBefore]));
                return;
            }

            listenerApi.dispatch(configWriteStarted([key]));
            let overdue = false;
            const notice = setTimeout(() => {
                overdue = true;
                overdueWrites += 1;
                if (overdueWrites === 1) listenerApi.dispatch(configWriteSettlementChanged(true));
            }, CONFIG_WRITE_NOTICE_MS);
            try {
                let saved = true;
                try {
                    await updateConfig({ [key]: item.value } as ConfigPatch);
                } catch {
                    saved = false;
                }
                const reread = await rereadConfig(listenerApi.dispatch, getState, [key]);
                settleConfigWrite(listenerApi.dispatch, getState(), item, shownBefore, saved, reread);
            } finally {
                clearTimeout(notice);
                if (overdue) {
                    overdueWrites -= 1;
                    if (overdueWrites === 0) listenerApi.dispatch(configWriteSettlementChanged(false));
                }
            }
        }
    });

    return listener;
}

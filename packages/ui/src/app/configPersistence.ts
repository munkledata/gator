import { createAction, createListenerMiddleware, isAnyOf } from '@reduxjs/toolkit';
import type { ConfigAuthority, ConfigSnapshotResult } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { updateConfig } from './utils/IpcUtils';
import {
    isWriteOnlyConfigKey,
    isConfigKey,
    parseLegacyConfigSnapshot,
    parseConfigItem,
    configItems,
    type ConfigKey,
    type ConfigItem,
    type ConfigValue
} from './configContract';
import {
    configWriteConfirmed,
    configWriteFailed,
    configWriteStarted
} from './slices/ConfigMutationSlice';
import {
    clearWriteOnlyConfig,
    restoreConfigAfterFailure,
    setConfig,
    setConfigBulk,
    type ConfigRestoreItem,
    type ConfigState
} from './slices/ConfigSlice';

interface StateWithConfig {
    config: ConfigState;
    bootstrap?: {
        configRevision?: number;
        configAuthorityMode?: ConfigAuthorityMode;
        configAuthority?: ConfigAuthority;
        configLegacyCompatibilityConfirmed?: boolean;
        configAuthorityRereadRevision?: number;
        configAuthorityRereadInFlight?: boolean;
        configAuthorityRereadTargetGeneration?: string | null;
        configAuthorityRereadTargetRevision?: number | null;
    };
}

type PendingConfigWrite = ConfigRestoreItem & {
    requested: ConfigValue;
    generation: number;
    authorityAtStart: ConfigRestoreItem;
};

export type ConfigAuthorityMode = 'unknown' | 'legacy' | 'versioned';

export type AcceptedServerConfigSnapshot =
    | {
        mode: 'legacy';
        items: ConfigItem[];
        advanceRevision: boolean;
        diagnostics?: string[];
    }
    | {
        mode: 'versioned';
        authority: ConfigAuthority;
        items: ConfigItem[];
        advanceRevision: boolean;
        allowGenerationChange: boolean;
        diagnostics?: string[];
    };

export type ConfigAuthorityRereadRequest =
    | { reason: 'commit' }
    | { reason: 'generation'; targetGeneration: string; targetRevision: number };

/** Route accepted daemon snapshots through the persistence coordinator so they cannot race writes. */
export const serverConfigSnapshotReceived = createAction<AcceptedServerConfigSnapshot>(
    'config/serverSnapshotReceived'
);
// Presentation only: one queue owner waits for an already dispatched mutation to settle.
// This action carries no setting names/values and grants no retry or cancellation authority.
export const configWriteSettlementChanged = createAction<boolean>('config/writeSettlementChanged');
export const configAuthorityRereadRequested = createAction<ConfigAuthorityRereadRequest>(
    'config/authorityRereadRequested'
);
export const configAuthorityRereadSettled = createAction<{ requestRevision: number }>(
    'config/authorityRereadSettled'
);
export const configAuthorityRereadFailed = createAction<{
    requestRevision: number;
    diagnostic: string;
}>('config/authorityRereadFailed');

interface AwaitableConfigAuthorityReread {
    readonly action: ReturnType<typeof configAuthorityRereadRequested>;
    readonly completion: Promise<void>;
}

// Keep completion capabilities outside Redux. The exact action identity transfers its one waiter
// into whichever configured listener receives it, so independently created stores cannot settle
// one another's work and no callback or configuration value enters action/state serialization.
const configAuthorityRereadCompletionByAction = new WeakMap<object, () => void>();

export const createAwaitableConfigAuthorityReread = (
    request: ConfigAuthorityRereadRequest
): AwaitableConfigAuthorityReread => {
    let complete!: () => void;
    const completion = new Promise<void>(resolve => {
        complete = resolve;
    });
    const action = configAuthorityRereadRequested(request);
    configAuthorityRereadCompletionByAction.set(action, complete);
    return { action, completion };
};

const CONFIG_AUTHORITY_REREAD_TIMEOUT_MS = 15_000;
const CONFIG_WRITE_TIMEOUT_MS = 15_000;

class ConfigAuthorityRereadTimeoutError extends Error {}
class ConfigWriteTimeoutError extends Error {}

const readConfigAuthorityWithDeadline = async (): Promise<ConfigSnapshotResult> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new ConfigAuthorityRereadTimeoutError()),
            CONFIG_AUTHORITY_REREAD_TIMEOUT_MS
        );
    });

    try {
        return await Promise.race([adminContractClient.getConfigSnapshot(), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

const readLegacyConfigWithDeadline = async (): Promise<unknown> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new ConfigAuthorityRereadTimeoutError()),
            CONFIG_AUTHORITY_REREAD_TIMEOUT_MS
        );
    });

    try {
        return await Promise.race([adminContractClient.getConfig(), timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

interface ConfigWriteAttempt {
    readonly observed: Promise<Awaited<ReturnType<typeof updateConfig>>>;
    readonly physical: Promise<Awaited<ReturnType<typeof updateConfig>>>;
}

const beginConfigWriteWithDeadline = (
    patch: Parameters<typeof updateConfig>[0]
): ConfigWriteAttempt => {
    const physical = updateConfig(patch);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new ConfigWriteTimeoutError()),
            CONFIG_WRITE_TIMEOUT_MS
        );
    });

    const observed = Promise.race([physical, timeout]).finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
    return { observed, physical };
};

const waitForConfigAuthorityRereadWithDeadline = async (
    completion: Promise<void>
): Promise<void> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(
            () => reject(new ConfigAuthorityRereadTimeoutError()),
            CONFIG_AUTHORITY_REREAD_TIMEOUT_MS
        );
    });

    try {
        await Promise.race([completion, timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

/**
 * Keep network work outside Redux reducers while preserving the existing synchronous controls.
 * Failed writes roll back only if they are still the newest request for that key, so an older
 * rejection can never overwrite a newer user choice.
 */
export function createConfigPersistenceListener() {
    const listener = createListenerMiddleware();
    const generations = new Map<ConfigKey, number>();
    const authoritative = new Map<ConfigKey, ConfigRestoreItem>();
    let writeQueue: Promise<void> = Promise.resolve();
    let nextGeneration = 0;
    let localAuthorityRevision = 0;
    let authorityRereadWork: Promise<void> | null = null;
    const authorityRereadCompletions = new Set<() => void>();
    const resolveAuthorityRereadCompletions = (): void => {
        const completions = [...authorityRereadCompletions];
        authorityRereadCompletions.clear();
        for (const complete of completions) complete();
    };
    // A versioned POST may normalize only fields from its own patch. Those values belong in the
    // visible slice, but the unversioned response must not become global or rollback authority.
    const nonAuthoritativeConfigUpdates = new WeakSet<object>();

    listener.startListening({
        actionCreator: serverConfigSnapshotReceived,
        effect: (action, listenerApi) => {
            // Listener effects run after reducers. Check the pre-dispatch authority as well as the
            // resulting state so an equal-revision replay rejected by BootstrapSlice cannot still
            // update ConfigSlice merely because its authority matches the retained one.
            const previous = listenerApi.getOriginalState() as StateWithConfig;
            if (action.payload.mode === 'versioned') {
                const previousAuthority = previous.bootstrap?.configAuthority;
                if (
                    previous.bootstrap?.configAuthorityMode === 'versioned' &&
                    previousAuthority
                ) {
                    if (
                        previousAuthority.generation === action.payload.authority.generation
                    ) {
                        if (action.payload.authority.revision <= previousAuthority.revision) return;
                    } else if (!action.payload.allowGenerationChange) {
                        return;
                    }
                }
            }

            const state = listenerApi.getState() as StateWithConfig;
            if (
                action.payload.mode === 'legacy' &&
                state.bootstrap?.configAuthorityMode === 'versioned'
            ) return;
            if (action.payload.mode === 'versioned') {
                const accepted = state.bootstrap?.configAuthority;
                if (
                    state.bootstrap?.configAuthorityMode !== 'versioned' ||
                    accepted?.generation !== action.payload.authority.generation ||
                    accepted.revision !== action.payload.authority.revision
                ) return;
            }

            const current = state.config;
            const updates: ConfigItem[] = [];
            const removals: ConfigRestoreItem[] = [];
            const snapshotKeys = new Set<ConfigKey>();
            const candidates: unknown[] = Array.isArray(action.payload.items)
                ? action.payload.items
                : [];

            for (const candidate of candidates) {
                const item = parseConfigItem(candidate);
                if (!item || isWriteOnlyConfigKey(item.name)) continue;
                snapshotKeys.add(item.name);

                // A live snapshot is the newest confirmed rollback point even while a more recent
                // local choice is still pending. Keep that choice visible until its own request
                // succeeds or fails, rather than allowing the event to overwrite it.
                authoritative.set(item.name, { name: item.name, value: item.value, existed: true });
                if (generations.has(item.name) || Object.is(current[item.name], item.value)) continue;
                updates.push({ ...item, saveToDb: false });
            }

            // These events and reads are complete snapshots. Record an explicit tombstone for every
            // previously visible/authoritative optional field that disappeared, while retaining an
            // optimistic pending choice until its own request settles.
            const previouslyKnownKeys = new Set<ConfigKey>(authoritative.keys());
            for (const key of Object.keys(current)) {
                if (isConfigKey(key)) previouslyKnownKeys.add(key);
            }
            for (const key of previouslyKnownKeys) {
                if (snapshotKeys.has(key) || isWriteOnlyConfigKey(key)) continue;
                const tombstone: ConfigRestoreItem = {
                    name: key,
                    value: undefined,
                    existed: false
                };
                authoritative.set(key, tombstone);
                if (
                    !generations.has(key) &&
                    Object.prototype.hasOwnProperty.call(current, key)
                ) removals.push(tombstone);
            }

            if (removals.length > 0) listenerApi.dispatch(restoreConfigAfterFailure(removals));
            if (updates.length > 0) listenerApi.dispatch(setConfigBulk(updates));
        }
    });

    listener.startListening({
        actionCreator: configAuthorityRereadRequested,
        effect: async (action, listenerApi) => {
            const completion = configAuthorityRereadCompletionByAction.get(action);
            if (completion) {
                configAuthorityRereadCompletionByAction.delete(action);
                authorityRereadCompletions.add(completion);
            }
            if (authorityRereadWork) return;
            while (true) {
                const initialState = listenerApi.getState() as StateWithConfig;
                if (!initialState.bootstrap?.configAuthorityRereadInFlight) return;
                let ownedRevision = initialState.bootstrap?.configAuthorityRereadRevision ?? 0;

                const work = (async (): Promise<void> => {
                    const settleUnlessSuperseded = (): boolean => {
                        listenerApi.dispatch(configAuthorityRereadSettled({
                            requestRevision: ownedRevision
                        }));
                        const latestRevision =
                            (listenerApi.getState() as StateWithConfig)
                                .bootstrap?.configAuthorityRereadRevision ?? 0;
                        if (latestRevision === ownedRevision) return true;
                        // A synchronous subscriber requested another read during settlement. Retain
                        // this worker instead of leaving the new in-flight request without an owner.
                        ownedRevision = latestRevision;
                        return false;
                    };

                    while (true) {
                        try {
                            const snapshot = await readConfigAuthorityWithDeadline();
                            let state = listenerApi.getState() as StateWithConfig;
                            const currentRevision =
                                state.bootstrap?.configAuthorityRereadRevision ?? 0;
                            if (currentRevision !== ownedRevision) {
                                ownedRevision = currentRevision;
                                continue;
                            }
                            const parsed = parseLegacyConfigSnapshot(snapshot.config);
                            if (parsed.quarantinedKeys.length > 0) {
                                throw new Error('unsupported configuration fields');
                            }
                            const items = configItems(parsed.values);
                            state = listenerApi.getState() as StateWithConfig;
                            const revisionAfterParse =
                                state.bootstrap?.configAuthorityRereadRevision ?? 0;
                            if (revisionAfterParse !== ownedRevision) {
                                ownedRevision = revisionAfterParse;
                                continue;
                            }

                            const currentAuthority = state.bootstrap?.configAuthority;
                            const targetGeneration =
                                state.bootstrap?.configAuthorityRereadTargetGeneration;
                            const targetRevision =
                                state.bootstrap?.configAuthorityRereadTargetRevision;
                            if (
                                targetGeneration === snapshot.authority.generation &&
                                targetRevision !== null &&
                                targetRevision !== undefined &&
                                snapshot.authority.revision < targetRevision
                            ) {
                                listenerApi.dispatch(configAuthorityRereadFailed({
                                    requestRevision: ownedRevision,
                                    diagnostic: 'startup.config.authority_reread_stale'
                                }));
                                if (settleUnlessSuperseded()) return;
                                continue;
                            }
                            const sameGeneration =
                                currentAuthority?.generation === snapshot.authority.generation;
                            if (
                                sameGeneration &&
                                snapshot.authority.revision <= (currentAuthority?.revision ?? -1)
                            ) {
                                if (snapshot.authority.revision < (currentAuthority?.revision ?? -1)) {
                                    listenerApi.dispatch(configAuthorityRereadFailed({
                                        requestRevision: ownedRevision,
                                        diagnostic: 'startup.config.authority_reread_stale'
                                    }));
                                }
                                if (settleUnlessSuperseded()) return;
                                continue;
                            }

                            listenerApi.dispatch(serverConfigSnapshotReceived({
                                mode: 'versioned',
                                authority: snapshot.authority,
                                items,
                                advanceRevision: true,
                                allowGenerationChange: !sameGeneration,
                                diagnostics: []
                            }));
                            if (settleUnlessSuperseded()) return;
                            continue;
                        } catch (error) {
                            const state = listenerApi.getState() as StateWithConfig;
                            const currentRevision =
                                state.bootstrap?.configAuthorityRereadRevision ?? 0;
                            if (currentRevision !== ownedRevision) {
                                ownedRevision = currentRevision;
                                continue;
                            }
                            listenerApi.dispatch(configAuthorityRereadFailed({
                                requestRevision: ownedRevision,
                                diagnostic: error instanceof ConfigAuthorityRereadTimeoutError
                                    ? 'startup.config.authority_reread_timed_out'
                                    : 'startup.config.authority_reread_failed'
                            }));
                            if (settleUnlessSuperseded()) return;
                            continue;
                        }
                    }
                })();
                authorityRereadWork = work;
                try {
                    await work;
                } finally {
                    if (authorityRereadWork === work) authorityRereadWork = null;
                }
                // A request can arrive after the inner Promise settles but before this finally block
                // clears its identity. Keep ownership in this same listener turn when that happens.
                const stateAfterFinalization = listenerApi.getState() as StateWithConfig;
                if (!stateAfterFinalization.bootstrap?.configAuthorityRereadInFlight) {
                    resolveAuthorityRereadCompletions();
                    return;
                }
            }
        }
    });

    listener.startListening({
        matcher: isAnyOf(setConfig, setConfigBulk),
        effect: async (action, listenerApi) => {
            if (!setConfig.match(action) && !setConfigBulk.match(action)) return;
            // Redux requires getOriginalState() to be called synchronously, before the first await.
            const original = (listenerApi.getOriginalState() as StateWithConfig).config;
            // Typed actions cover normal callers; this runtime guard also closes devtools/plugins
            // and stale JavaScript bundles that can still dispatch arbitrary action payloads.
            const candidates: unknown[] = setConfig.match(action)
                ? [action.payload]
                : Array.isArray(action.payload) ? action.payload : [];
            const validByName = new Map<ConfigKey, ConfigItem>();
            for (const candidate of candidates) {
                const item = parseConfigItem(candidate);
                if (
                    item &&
                    !(item.saveToDb === false && isWriteOnlyConfigKey(item.name))
                ) validByName.set(item.name, item);
            }
            const validItems = [...validByName.values()];
            const persisted = validItems.filter(item => item.saveToDb ?? true);
            const establishesAuthority = !nonAuthoritativeConfigUpdates.delete(action);
            if (establishesAuthority) {
                if (validItems.some(
                    item => item.saveToDb === false && !isWriteOnlyConfigKey(item.name)
                )) localAuthorityRevision += 1;
                for (const item of validItems) {
                    if (item.saveToDb === false && !isWriteOnlyConfigKey(item.name)) {
                        authoritative.set(item.name, {
                            name: item.name,
                            value: item.value,
                            existed: true
                        });
                    }
                }
            }
            if (persisted.length === 0) return;

            // One bulk action becomes one atomic daemon patch instead of several independent calls.
            // A later duplicate key in the action deliberately wins, matching the reducer.
            const pendingByName = new Map<ConfigKey, PendingConfigWrite>();
            for (const item of persisted) {
                let authorityAtStart = authoritative.get(item.name);
                if (!authorityAtStart) {
                    authorityAtStart = isWriteOnlyConfigKey(item.name)
                        ? { name: item.name, value: undefined, existed: false }
                        : {
                            name: item.name,
                            value: original[item.name],
                            existed: Object.prototype.hasOwnProperty.call(original, item.name)
                        };
                    authoritative.set(item.name, authorityAtStart);
                }
                const generation = ++nextGeneration;
                generations.set(item.name, generation);
                pendingByName.set(item.name, {
                    name: item.name,
                    requested: item.value,
                    value: authorityAtStart.value,
                    existed: authorityAtStart.existed,
                    generation,
                    authorityAtStart
                });
            }

            const patch = Object.fromEntries(
                [...pendingByName.values()].map(item => [item.name, item.requested])
            );
            listenerApi.dispatch(configWriteStarted([...pendingByName.keys()]));

            // Config writes are rare and may show native confirmation. Serialize admitted calls so
            // prompt requests have deterministic server order and two confirmations cannot overlap.
            // A timed-out physical request is not cancellable, so it must retain queue ownership.
            let releaseQueue!: () => void;
            const previousWrite = writeQueue;
            writeQueue = new Promise<void>(resolve => {
                releaseQueue = resolve;
            });
            await previousWrite;

            const rereadAuthorityAfterAmbiguousWrite = async (): Promise<void> => {
                const startingState = listenerApi.getState() as StateWithConfig;
                const startingBootstrap = startingState.bootstrap;
                if (
                    startingBootstrap?.configAuthorityMode === 'legacy' &&
                    startingBootstrap.configAuthority === undefined &&
                    startingBootstrap.configLegacyCompatibilityConfirmed === true &&
                    startingBootstrap.configAuthorityRereadInFlight !== true
                ) {
                    const startingConfigRevision = startingBootstrap.configRevision ?? 0;
                    const startingLocalAuthorityRevision = localAuthorityRevision;
                    try {
                        const snapshot = await readLegacyConfigWithDeadline();
                        const parsed = parseLegacyConfigSnapshot(snapshot);
                        if (parsed.quarantinedKeys.length > 0) return;

                        const currentBootstrap =
                            (listenerApi.getState() as StateWithConfig).bootstrap;
                        if (
                            currentBootstrap?.configAuthorityMode !== 'legacy' ||
                            currentBootstrap.configAuthority !== undefined ||
                            currentBootstrap.configLegacyCompatibilityConfirmed !== true ||
                            currentBootstrap.configAuthorityRereadInFlight === true ||
                            (currentBootstrap.configRevision ?? 0) !== startingConfigRevision ||
                            localAuthorityRevision !== startingLocalAuthorityRevision
                        ) return;

                        listenerApi.dispatch(serverConfigSnapshotReceived({
                            mode: 'legacy',
                            items: configItems(parsed.values),
                            advanceRevision: true,
                            diagnostics: []
                        }));
                    } catch {
                        // The write still settles through its previous confirmed rollback point.
                    }
                    return;
                }

                // Unknown/transitional sessions use the strict path too: only a versioned snapshot
                // may establish or replace authority without bootstrap's exact legacy-404 proof.
                const reread = createAwaitableConfigAuthorityReread({ reason: 'commit' });
                try {
                    listenerApi.dispatch(reread.action);
                    await waitForConfigAuthorityRereadWithDeadline(reread.completion);
                } catch {
                    // The shared reread continues independently if only this observer times out.
                }
            };

            const writeAttempt = beginConfigWriteWithDeadline(patch);
            let observedWriteTimedOut = false;
            try {
                const confirmed = await writeAttempt.observed;
                const confirmedItems = configItems(confirmed);
                const confirmedByName = new Map(
                    confirmedItems.map(item => [item.name, item] as const)
                );
                // The current daemon returns the complete sanitized config. An absent requested
                // non-secret is not an acknowledgement: accepting it would turn an optimistic
                // value into false server truth. Secret omissions are deliberate sanitization.
                for (const item of pendingByName.values()) {
                    if (
                        !isWriteOnlyConfigKey(item.name) &&
                        !confirmedByName.has(item.name)
                    ) {
                        throw new Error('The server did not confirm every requested configuration field');
                    }
                }
                const responseState = listenerApi.getState() as StateWithConfig;
                const versionedMode =
                    responseState.bootstrap?.configAuthorityMode === 'versioned';
                const current = responseState.config;
                const normalized: ConfigItem[] = [];
                const authoritativeRemovals: ConfigRestoreItem[] = [];
                const confirmedKeys: ConfigKey[] = [];
                const secretsToClear: ConfigKey[] = [];
                // The config route returns the complete sanitized config. Record every returned
                // value as the latest server truth, including fields normalized or changed as a
                // side effect of this write.
                if (!versionedMode) {
                    for (const item of confirmedItems) {
                        authoritative.set(item.name, {
                            name: item.name,
                            value: item.value,
                            existed: true
                        });
                    }
                }
                for (const item of pendingByName.values()) {
                    const isWriteOnly = isWriteOnlyConfigKey(item.name);
                    if (isWriteOnly) {
                        authoritative.set(item.name, { name: item.name, value: undefined, existed: false });
                    }
                    if (generations.get(item.name) !== item.generation) continue;
                    generations.delete(item.name);
                    confirmedKeys.push(item.name);
                    // The daemon omits write-only secrets from its response. Forget their
                    // optimistic staging values as soon as this request is authoritatively
                    // confirmed, without clearing a newer request for the same key.
                    if (isWriteOnly) {
                        if (Object.is(current[item.name], item.requested)) secretsToClear.push(item.name);
                        continue;
                    }
                    const latestAuthority = authoritative.get(item.name);
                    if (versionedMode && latestAuthority !== item.authorityAtStart) {
                        // A complete v2 snapshot accepted after this write began outranks the
                        // unversioned POST response. Reveal that retained value (or absence) now
                        // that this key is no longer hidden by an optimistic pending generation.
                        const authoritativeItem = latestAuthority?.existed
                            ? parseConfigItem({
                                name: item.name,
                                value: latestAuthority.value,
                                saveToDb: false
                            })
                            : null;
                        if (authoritativeItem) {
                            if (!Object.is(current[item.name], authoritativeItem.value)) {
                                normalized.push(authoritativeItem);
                            }
                        } else if (Object.prototype.hasOwnProperty.call(current, item.name)) {
                            authoritativeRemovals.push({
                                name: item.name,
                                value: undefined,
                                existed: false
                            });
                        }
                        continue;
                    }
                    // In versioned mode this response may confirm only fields from this patch. It
                    // may normalize one of those values, so apply that requested-field result
                    // without treating the unversioned full response as global or rollback truth.
                    const confirmedItem = confirmedByName.get(item.name);
                    if (
                        versionedMode &&
                        confirmedItem &&
                        !Object.is(current[item.name], confirmedItem.value)
                    ) {
                        normalized.push({ ...confirmedItem, saveToDb: false });
                    }
                }
                if (!versionedMode) {
                    for (const item of confirmedItems) {
                        // Never let an older full response overwrite a newer queued choice.
                        if (generations.has(item.name) || Object.is(current[item.name], item.value)) continue;
                        normalized.push({ ...item, saveToDb: false });
                    }
                }
                if (normalized.length > 0) {
                    const normalizedUpdate = setConfigBulk(normalized);
                    if (versionedMode) nonAuthoritativeConfigUpdates.add(normalizedUpdate);
                    listenerApi.dispatch(normalizedUpdate);
                }
                if (authoritativeRemovals.length > 0) {
                    listenerApi.dispatch(restoreConfigAfterFailure(authoritativeRemovals));
                }
                if (secretsToClear.length > 0) listenerApi.dispatch(clearWriteOnlyConfig(secretsToClear));
                if (confirmedKeys.length > 0) listenerApi.dispatch(configWriteConfirmed(confirmedKeys));
                if (versionedMode) {
                    // The unversioned POST response acknowledges only this patch. A bounded
                    // versioned reread supplies all global and future rollback authority.
                    listenerApi.dispatch(configAuthorityRereadRequested({ reason: 'commit' }));
                }
            } catch (error) {
                observedWriteTimedOut = error instanceof ConfigWriteTimeoutError;
                if (observedWriteTimedOut) listenerApi.dispatch(configWriteSettlementChanged(true));
                await rereadAuthorityAfterAmbiguousWrite();
                const current = (listenerApi.getState() as StateWithConfig).config;
                const rollback: ConfigRestoreItem[] = [];
                const failedKeys: ConfigKey[] = [];
                for (const item of pendingByName.values()) {
                    if (generations.get(item.name) === item.generation) {
                        failedKeys.push(item.name);
                        generations.delete(item.name);
                        if (!Object.is(current[item.name], item.requested)) continue;
                        rollback.push(authoritative.get(item.name) ?? item);
                    }
                }
                if (rollback.length > 0) listenerApi.dispatch(restoreConfigAfterFailure(rollback));
                if (failedKeys.length > 0) listenerApi.dispatch(configWriteFailed(failedKeys));
            } finally {
                try {
                    if (observedWriteTimedOut) {
                        // The bridge request cannot be cancelled. Keep this queue turn until that
                        // exact physical request settles, then reread once more: a native prompt may
                        // legitimately outlive the UI deadline and commit after the first recovery
                        // read. Releasing earlier would let a late older write race a newer choice.
                        // If the bridge never settles, later writes remain deliberately quarantined;
                        // admitting them would make their order unknowable without server-side
                        // preconditions or request cancellation.
                        try {
                            await writeAttempt.physical;
                        } catch {
                            // Rejection is also ambiguous after the observer timed out. The second
                            // fenced reread below remains the only authority for the final value.
                        }
                        await rereadAuthorityAfterAmbiguousWrite();
                    }
                } finally {
                    if (observedWriteTimedOut) listenerApi.dispatch(configWriteSettlementChanged(false));
                    releaseQueue();
                }
            }
        }
    });

    return listener;
}

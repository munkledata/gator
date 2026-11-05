import type { Operation } from "../api/Operation";
import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import { createRcsControlPlane, type RcsSidecarHandle } from "../api/operations/rcsOperations";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { Service } from "../core/lifecycle";
import { reportSkippedClearTables, type RcsCacheStore } from "./RcsCacheStore";
import { RcsListener, type RcsEventSource, type RcsFanoutSinks, type RcsListenerDeps } from "./RcsListener";
import type { RcsMediaCache } from "./RcsMediaCache";
import type { RcsPhoneEpochGate } from "./RcsPhoneEpochGate";
import { RcsReconciler, type RcsReconcilerSource } from "./RcsReconciler";
import { RcsRefreshIpcService } from "./RcsRefreshIpcService";
import type { RcsSender } from "./RcsSender";
import type { RcsSidecarStatus } from "./RcsSidecarService";
import { readFirefoxGoogleCookies, sweepOrphanedFirefoxCookieSnapshots } from "./firefoxCookies";

export interface RcsControlRuntimeOptions {
    sidecar: RcsSidecarHandle &
        RcsEventSource &
        RcsReconcilerSource & {
            onRequestAuthorityInvalidated(listener: () => void): () => void;
            onStatusObserved(listener: (status: RcsSidecarStatus) => void): () => void;
        };
    enabled: () => boolean;
    configEvents: Pick<EventBus<ConfigEvents>, "on">;
    cache: RcsCacheStore;
    phoneEpochGate: RcsPhoneEpochGate;
    media: Pick<RcsMediaCache, "prefetch" | "revoke" | "clear">;
    sender: Pick<RcsSender, "pauseAndDrain" | "resumeAfterPause" | "resumeAfterVerifiedReplacement">;
    fanout: RcsFanoutSinks;
    notifyBridgeDown: NonNullable<RcsListenerDeps["notifyBridgeDown"]>;
    reconcileEnabled: () => boolean;
    discoveryMinutes: () => number;
    refreshSocketPath: string;
    privateTemporaryDirectory: string;
    logger: Logger;
}

export interface RcsControlRuntime {
    operations: Operation[];
    services: {
        identityBootstrap: Service;
        refreshIpc: Service;
        listener: Service;
        reconciler: Service;
        controlPlane: Service;
    };
}

/**
 * Compose the managed RCS control plane and its three independently supervised ingestion services.
 * The cache, media cache, and sidecar are borrowed; their lifecycle remains with the root.
 */
export function composeRcsControlRuntime(options: RcsControlRuntimeOptions): RcsControlRuntime {
    const closePhoneEpoch = (): void => {
        options.phoneEpochGate.close();
        options.media.revoke();
    };
    const clearPhoneEpochData = (phoneId: string, providerEpoch: string): void => {
        const mediaResult = options.media.clear();
        if (mediaResult.remaining.count !== 0 || mediaResult.remaining.size !== 0) {
            throw new Error("RCS decrypted-media cache is not empty after phone-epoch cleanup");
        }
        // A readable replacement marker is not enough to prove the pathname swap survived a
        // crash: directory fsync happens after rename. Any cleanup error keeps writers paused and
        // makes the reconciler repeat the complete scrub before opening this phone epoch.
        reportSkippedClearTables(
            options.logger,
            "new-pairing",
            options.cache.clearForProviderEpoch(phoneId, providerEpoch)
        );
    };

    // A crash between copying Firefox's cookie jar and deleting the copy leaves the whole jar on
    // disk. Nothing else knows the prefix, so sweep leftovers once per daemon start.
    const sweptCookieSnapshots = sweepOrphanedFirefoxCookieSnapshots(options.privateTemporaryDirectory);
    if (sweptCookieSnapshots > 0) {
        options.logger.info(`rcs: removed orphaned Firefox cookie snapshots; count=${sweptCookieSnapshots}`);
    }

    const listener = new RcsListener({
        source: options.sidecar,
        enabled: options.enabled,
        identityReady: () => options.phoneEpochGate.isReady(),
        acceptsIdentity: (phoneId, providerEpoch) => options.phoneEpochGate.acceptsIdentity(phoneId, providerEpoch),
        currentPhoneId: () => options.phoneEpochGate.currentPhoneId(),
        currentProviderEpoch: () => options.phoneEpochGate.currentProviderEpoch(),
        cache: options.cache,
        fanout: options.fanout,
        notifyBridgeDown: options.notifyBridgeDown,
        prefetchMedia: (messageId, mediaId, providerEpoch) => options.media.prefetch(messageId, mediaId, providerEpoch),
        logger: options.logger
    });

    // Assigned after the reconciler is constructed because each side's lifecycle callbacks need
    // the other. The callbacks cannot run until composition has finished the assignment.
    // eslint-disable-next-line prefer-const
    let controlPlane!: ReturnType<typeof createRcsControlPlane>;
    const reconciler = new RcsReconciler({
        source: options.sidecar,
        cache: options.cache,
        enabled: options.enabled,
        reconcileEnabled: options.reconcileEnabled,
        discoveryMinutes: options.discoveryMinutes,
        phoneEpochGate: {
            close: closePhoneEpoch,
            open: (phoneId, providerEpoch) => options.phoneEpochGate.open(phoneId, providerEpoch)
        },
        onPhoneEpochReady: () => {
            listener.phoneEpochReady();
            void options.sender
                .resumeAfterVerifiedReplacement()
                .catch(error =>
                    options.logger.error(
                        `rcs sender resume after phone verification failed; ${formatSafeErrorMetadata(error)}`
                    )
                );
        },
        resetPhoneEpoch: (phoneId, providerEpoch) =>
            controlPlane.tryRunMaintenance(async () => {
                const [senderResult, listenerResult] = await Promise.allSettled([
                    options.sender.pauseAndDrain(),
                    listener.pauseIngestion()
                ]);
                if (
                    senderResult.status !== "fulfilled" ||
                    senderResult.value !== true ||
                    listenerResult.status !== "fulfilled" ||
                    listenerResult.value !== true
                ) {
                    // No destructive work began, so undo any half-completed pause. A later status
                    // tick can make a clean attempt without leaving healthy writers wedged.
                    await Promise.allSettled([
                        Promise.resolve().then(() => listener.resumeIngestion()),
                        Promise.resolve().then(() => options.sender.resumeAfterPause())
                    ]);
                    throw new Error("Local RCS writers could not pause for phone-epoch cleanup");
                }

                options.cache.pauseConversationWrites();
                // Media goes first because clear() retires its fetch generation. If either erase
                // fails, keep every writer paused so old and new phone namespaces cannot mix.
                clearPhoneEpochData(phoneId, providerEpoch);

                let cacheResumed = true;
                try {
                    options.cache.resumeConversationWrites();
                } catch {
                    cacheResumed = false;
                }
                const [listenerResume, senderResume] = await Promise.allSettled([
                    Promise.resolve().then(() => listener.resumeIngestion()),
                    Promise.resolve().then(() => options.sender.resumeAfterPause())
                ]);
                if (
                    !cacheResumed ||
                    listenerResume.status !== "fulfilled" ||
                    listenerResume.value !== true ||
                    senderResume.status !== "fulfilled"
                ) {
                    throw new Error("Local RCS writers did not resume after phone-epoch cleanup");
                }
            }),
        onRecovered: (message, isNew) => listener.fanoutRecovered(message, isNew),
        onRecoveredReactions: message => listener.relayRecoveredReactions(message),
        prefetchMedia: (messageId, mediaId, providerEpoch) => options.media.prefetch(messageId, mediaId, providerEpoch),
        logger: options.logger
    });

    listener.setReconcilerHooks({
        hintDiscovery: () => reconciler.hintDiscovery(),
        setThrottled: on => reconciler.setThrottled(on)
    });

    // A sidecar that just (re)started answers /status long before the reconciler's next tick. While
    // the phone gate is closed the listener does not even open the event stream, so every text that
    // arrives in that window would be lost. Run one pass now; it reopens the gate from that answer.
    options.sidecar.onStatusObserved(status => {
        if (!status.paired || options.phoneEpochGate.isReady()) return;
        // tick() never rejects; the returned promise exists for tests that await one pass.
        void reconciler.wake();
    });

    options.sidecar.onRequestAuthorityInvalidated(() => {
        reconciler.invalidateInFlight();
        closePhoneEpoch();
        listener.invalidateInFlight();
        // pauseAndDrain closes sender admission before returning its Promise. Reopening is owned by
        // the next verified phone epoch, so neither old nor newly admitted work can cross a child.
        void options.sender
            .pauseAndDrain()
            .catch(error =>
                options.logger.error(
                    `rcs sender pause after sidecar invalidation failed; ${formatSafeErrorMetadata(error)}`
                )
            );
    });

    const identityBootstrap: Service = {
        name: "rcs-phone-identity-bootstrap",
        async start() {
            closePhoneEpoch();
            await reconciler.establishInitialPhoneEpoch(async (phoneId, providerEpoch) => {
                // No listener, reconciler timer, sender admission, or control admission has
                // started yet, so startup can scrub both stores without entering the live gate.
                clearPhoneEpochData(phoneId, providerEpoch);
                return true;
            });
        },
        stop() {
            closePhoneEpoch();
        }
    };

    controlPlane = createRcsControlPlane({
        rcs: options.sidecar,
        enabled: options.enabled,
        logger: options.logger,
        readCookies: () =>
            readFirefoxGoogleCookies({
                privateTemporaryDirectory: options.privateTemporaryDirectory
            }),
        invalidateInFlightReconciliation: () => reconciler.invalidateInFlight(),
        closePhoneEpochGate: closePhoneEpoch,
        startClosed: true,
        localCleanup: {
            quiesce: async () => {
                closePhoneEpoch();
                // Sender pause closes local outbound admission synchronously before either
                // ingestion drain can yield, then settles local continuations. The later sidecar
                // /unpair call owns the separate Go mutation gate and exact pre-deletion drain.
                const [senderResult, listenerResult, reconcilerResult] = await Promise.allSettled([
                    options.sender.pauseAndDrain(),
                    listener.pauseIngestion(),
                    reconciler.pauseAndDrain()
                ]);
                if (
                    senderResult.status !== "fulfilled" ||
                    senderResult.value !== true ||
                    listenerResult.status !== "fulfilled" ||
                    listenerResult.value !== true ||
                    reconcilerResult.status !== "fulfilled" ||
                    reconcilerResult.value !== true
                ) {
                    return false;
                }
                // Both asynchronous writers are now drained. Close the store's synchronous final
                // publication gate so an already-admitted outbound new-chat continuation cannot
                // repopulate the database after the destructive clear.
                options.cache.pauseConversationWrites();
                return true;
            },
            requirePhoneEpochCleanup: () => {
                options.cache.requirePhoneEpochCleanup();
            },
            resume: async () => {
                let cacheResumed = true;
                try {
                    options.cache.resumeConversationWrites();
                } catch {
                    cacheResumed = false;
                }
                const [listenerResult, reconcilerResult, senderResult] = await Promise.allSettled([
                    Promise.resolve().then(() => listener.resumeIngestion()),
                    Promise.resolve().then(() => reconciler.resumeReconciliation()),
                    Promise.resolve().then(() => options.sender.resumeAfterPause())
                ]);
                return (
                    cacheResumed &&
                    listenerResult.status === "fulfilled" &&
                    listenerResult.value === true &&
                    reconcilerResult.status === "fulfilled" &&
                    reconcilerResult.value === true &&
                    senderResult.status === "fulfilled"
                );
            },
            clearDatabase: () => {
                reportSkippedClearTables(options.logger, "unpair", options.cache.clearForUnpair());
            },
            clearMedia: () => {
                const result = options.media.clear();
                if (result.remaining.count !== 0 || result.remaining.size !== 0) {
                    throw new Error("RCS decrypted-media cache is not empty after cleanup");
                }
            }
        }
    });

    const refreshIpc = new RcsRefreshIpcService({
        socketPath: options.refreshSocketPath,
        refresh: controlPlane.triggerFirefoxRefresh,
        enabled: options.enabled,
        logger: options.logger
    });

    options.configEvents.on("config-changed", changes => {
        if (changes.some(change => change.key === "rcsEnabled") && !options.enabled()) {
            reconciler.invalidateInFlight();
            closePhoneEpoch();
            listener.invalidateInFlight();
        }
    });

    return {
        operations: controlPlane.operations,
        services: { identityBootstrap, refreshIpc, listener, reconciler, controlPlane: controlPlane.service }
    };
}

import type { Operation } from "../api/Operation";
import {
    createRcsControlPlane,
    type RcsSidecarHandle
} from "../api/operations/rcsOperations";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { RcsCacheStore } from "./RcsCacheStore";
import {
    RcsListener,
    type RcsEventSource,
    type RcsFanoutSinks,
    type RcsListenerDeps
} from "./RcsListener";
import type { RcsMediaCache } from "./RcsMediaCache";
import { RcsReconciler, type RcsReconcilerSource } from "./RcsReconciler";
import { RcsRefreshIpcService } from "./RcsRefreshIpcService";
import type { RcsSender } from "./RcsSender";
import { readFirefoxGoogleCookies } from "./firefoxCookies";

export interface RcsControlRuntimeOptions {
    sidecar: RcsSidecarHandle & RcsEventSource & RcsReconcilerSource;
    enabled: () => boolean;
    cache: RcsCacheStore;
    media: Pick<RcsMediaCache, "prefetch" | "clear">;
    sender: Pick<RcsSender, "pauseAndDrain" | "resumeAfterPause">;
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
    const listener = new RcsListener({
        source: options.sidecar,
        enabled: options.enabled,
        cache: options.cache,
        fanout: options.fanout,
        notifyBridgeDown: options.notifyBridgeDown,
        prefetchMedia: mediaId => options.media.prefetch(mediaId),
        logger: options.logger
    });

    const reconciler = new RcsReconciler({
        source: options.sidecar,
        cache: options.cache,
        enabled: options.enabled,
        reconcileEnabled: options.reconcileEnabled,
        discoveryMinutes: options.discoveryMinutes,
        onRecovered: (message, isNew) => listener.fanoutRecovered(message, isNew),
        prefetchMedia: mediaId => options.media.prefetch(mediaId),
        logger: options.logger
    });

    listener.setReconcilerHooks({
        hintDiscovery: () => reconciler.hintDiscovery(),
        setThrottled: on => reconciler.setThrottled(on)
    });

    const controlPlane = createRcsControlPlane({
        rcs: options.sidecar,
        enabled: options.enabled,
        logger: options.logger,
        readCookies: () => readFirefoxGoogleCookies({
            privateTemporaryDirectory: options.privateTemporaryDirectory
        }),
        startClosed: true,
        localCleanup: {
            quiesce: async () => {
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
                options.cache.clearForUnpair();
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

    return {
        operations: controlPlane.operations,
        services: { refreshIpc, listener, reconciler, controlPlane: controlPlane.service }
    };
}

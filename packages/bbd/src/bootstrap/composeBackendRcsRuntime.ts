import path from "node:path";
import type { OperationRegistry } from "../api/registry";
import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { composeRcsMedia, type RcsMediaComposition } from "../rcs/composeRcsMedia";
import type { RcsOutboundComposition } from "../rcs/composeRcsOutbound";
import { composeRcsSidecar, type RcsSidecarCompositionOptions } from "../rcs/composeRcsSidecar";
import type { RcsCacheStore } from "../rcs/RcsCacheStore";
import type { RcsSidecarService } from "../rcs/RcsSidecarService";

export interface BackendRcsRuntimeOptions {
    readBinPath: () => string | undefined;
    readPort: () => number | undefined;
    userDataDirectory: string;
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    pushBridgeAlert: RcsSidecarCompositionOptions["pushBridgeAlert"];
    logger: Logger;
    outbound: Pick<RcsOutboundComposition, "attachSidecar">;
    cache: RcsCacheStore;
    /** RCS data gate: config enabled and the current process has verified the phone epoch. */
    dataEnabled: () => boolean;
    /** Exact pairing epoch admitted by the process-local RCS identity gate. */
    currentProviderEpoch: () => string | undefined;
    registry: Pick<OperationRegistry, "registerAll">;
}

export interface BackendRcsRuntimeComposition {
    sidecar: RcsSidecarService;
    media: RcsMediaComposition;
}

/** Compose the RCS sidecar, bind outbound routing, then compose and register shared media. */
export function composeBackendRcsRuntime(options: BackendRcsRuntimeOptions): BackendRcsRuntimeComposition {
    const sidecar = composeRcsSidecar({
        binPath: options.readBinPath(),
        port: options.readPort(),
        sessionFile: path.join(options.userDataDirectory, "rcs-session.json"),
        configStore: options.configStore,
        configBus: options.configBus,
        pushBridgeAlert: options.pushBridgeAlert,
        logger: options.logger
    });
    options.outbound.attachSidecar(sidecar);

    const media = composeRcsMedia({
        cache: options.cache,
        sidecar,
        enabled: options.dataEnabled,
        currentProviderEpoch: options.currentProviderEpoch,
        cacheDir: path.join(options.userDataDirectory, "cache", "rcs-media"),
        logger: options.logger
    });
    options.registry.registerAll(media.operations);

    return { sidecar, media };
}

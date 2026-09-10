import {
    createNetworkTransitionCoordinator,
    type NetworkTransitionCoordinator,
    type NetworkTransitionDeps
} from "../api/operations/adminOperations";
import type { ConfigService } from "../config/ConfigService";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { ZrokTunnel } from "./ZrokTunnel";

export interface ZrokCompositionOptions {
    binPath: string;
    configStore: Pick<ConfigStore, "getConfig">;
    configService: ConfigService;
    /** Live dedicated-listener target; null fails closed until that listener owns a port. */
    getBackendTarget: () => string | null;
    /** Server-address rotation reaches compatibility plus server:read device sockets. */
    emitToAuthed: (event: string, data: unknown) => void;
    /** Sanitized config events remain compatibility/dashboard-only. */
    emitConfig: (event: string, data: unknown) => void;
    pushNewServer: (url: string) => Promise<void>;
    getLanIpv4?: NetworkTransitionDeps["getLanIpv4"];
    logger: Logger;
}

export interface ZrokComposition {
    networkTransitions: NetworkTransitionCoordinator;
    service: Service;
    /** Owner-authoritative binary availability used by capability/status surfaces. */
    isAvailable: () => boolean;
}

/** Own the one Zrok process and its serialized operator/publication control plane. */
export function composeZrok(options: ZrokCompositionOptions): ZrokComposition {
    const tunnel = new ZrokTunnel({
        binPath: options.binPath,
        settings: () => {
            const config = options.configStore.getConfig();
            return {
                enabled: config.tunnelProvider === "zrok" || Boolean(config.enableZrok ?? config.enable_zrok),
                token: String(config.zrokToken || config.zrok_token || ""),
                backendTarget: options.getBackendTarget()
            };
        },
        onUrl: async (url, { signal }) => {
            // A stopped generation cannot publish after a later serialized LAN transition.
            if (signal.aborted) return;
            await options.configService.update({
                serverAddress: url,
                server_address: undefined
            });
            if (signal.aborted) return;
            options.emitToAuthed("new-server", url);
            await options
                .pushNewServer(url)
                .catch(error =>
                    options.logger.error(
                        `backend: push delivery failed; source=new-server; ${formatSafeErrorMetadata(error)}`
                    )
                );
        },
        logger: options.logger
    });

    const networkTransitions = createNetworkTransitionCoordinator({
        configService: options.configService,
        zrok: tunnel,
        emit: options.emitConfig,
        getLanIpv4: options.getLanIpv4,
        logger: options.logger
    });
    const service: Service = {
        name: "zrok",
        start: () => tunnel.start(),
        stop: () => tunnel.stop(),
        health: () => tunnel.health()
    };

    return {
        networkTransitions,
        service,
        isAvailable: () => tunnel.isAvailable()
    };
}

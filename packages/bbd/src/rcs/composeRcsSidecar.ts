import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { RcsSidecarService } from "./RcsSidecarService";

export interface RcsSidecarCompositionOptions {
    binPath?: string;
    port?: number;
    sessionFile: string;
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    pushBridgeAlert: (info: {
        alertType: string;
        title: string;
        body: string;
        providerEpoch: string | null;
    }) => Promise<void>;
    logger: Logger;
}

/** Own the RCS child, live settings refresh, and supervisor-observed outage alert policy. */
export function composeRcsSidecar(options: RcsSidecarCompositionOptions): RcsSidecarService {
    const sidecar = new RcsSidecarService({
        binPath: options.binPath,
        port: options.port,
        sessionFile: options.sessionFile,
        settings: () => {
            const config = options.configStore.getConfig();
            return {
                enabled: Boolean(config.rcsEnabled),
                pingMinutes: Number(config.rcsPingMinutes ?? 20)
            };
        },
        onFault: fault => {
            if (fault.kind !== "burst-exhausted" && fault.kind !== "spawn-failed") return;
            void options
                .pushBridgeAlert({
                    alertType: "SIDECAR_DEAD",
                    title: "RCS bridge is down",
                    body:
                        fault.nextRetryMs > 0
                            ? `The Google Messages bridge keeps failing to start. Retrying every ${Math.round(
                                  fault.nextRetryMs / 60_000
                              )} min — you may need to re-authenticate on the server dashboard.`
                            : "The Google Messages bridge could not be started. Check the server dashboard.",
                    // A failed child has no trusted live pairing to stamp. Keep the field explicit so
                    // consumers distinguish this supervisor condition from an epoch-qualified alert.
                    providerEpoch: null
                })
                .catch(error =>
                    options.logger.error(
                        `backend: push delivery failed; source=rcs-sidecar-fault; ${formatSafeErrorMetadata(error)}`
                    )
                );
        },
        logger: options.logger
    });

    options.configBus.on("config-changed", changes => {
        if (changes.some(change => change.key === "rcsEnabled" || change.key === "rcsPingMinutes")) {
            return sidecar
                .refresh()
                .catch(error =>
                    options.logger.error(
                        `backend: service refresh failed; service=rcs-sidecar; ${formatSafeErrorMetadata(error)}`
                    )
                );
        }
    });

    return sidecar;
}

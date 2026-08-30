import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { HealthStatus, Service } from "../core/lifecycle";
import { DownloadGrantService } from "./downloadGrant";
import type { Operation } from "./Operation";
import { buildDownloadGrantOperations } from "./operations/downloadGrantOperations";

export interface DownloadGrantCompositionOptions {
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    rotateOnPasswordChange: boolean;
}

export interface DownloadGrantComposition {
    grants: DownloadGrantService;
    operations: Operation[];
    service: Service;
}

/** Compose one in-memory grant authority shared by minting, verification, rotation, and teardown. */
export function composeDownloadGrants(options: DownloadGrantCompositionOptions): DownloadGrantComposition {
    // No key exists during fallible backend composition. The supervised service creates it before
    // HTTP starts and rollback/stop zeroes the exact owned buffer.
    const grants = new DownloadGrantService({ initiallyActive: false });
    options.configBus.on("config-changed", changes => {
        if (options.rotateOnPasswordChange && changes.some(change => change.key === "password")) {
            grants.rotate();
        }
    });

    return {
        grants,
        operations: buildDownloadGrantOperations(grants),
        service: {
            name: "download-grants",
            start: () => grants.start(),
            stop: () => grants.stop(),
            health: (): HealthStatus =>
                grants.isActive()
                    ? {
                          ok: true,
                          detail: "Download grant signing is active",
                          classification: { state: "healthy", requirement: "required" }
                      }
                    : {
                          ok: false,
                          detail: "Download grant signing is unavailable",
                          classification: { state: "unhealthy", requirement: "required" }
                      }
        }
    };
}

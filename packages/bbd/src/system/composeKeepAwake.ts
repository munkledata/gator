import type { Operation } from "../api/Operation";
import { buildKeepAwakeOperations } from "../api/operations/runtimeStatusOperations";
import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { CaffeinateService } from "./CaffeinateService";

export interface KeepAwakeCompositionOptions {
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    logger: Logger;
}

export interface KeepAwakeComposition {
    operations: Operation[];
    service: CaffeinateService;
}

/** Compose the single keep-awake authority, its live config refresh, and admin operations. */
export function composeKeepAwake(options: KeepAwakeCompositionOptions): KeepAwakeComposition {
    const service = new CaffeinateService({
        settings: () => ({ enabled: Boolean(options.configStore.getConfig().autoCaffeinate) }),
        logger: options.logger
    });

    options.configBus.on("config-changed", changes => {
        if (changes.some(change => change.key === "autoCaffeinate")) return service.refresh();
    });

    return {
        operations: buildKeepAwakeOperations({ keepAwake: service }),
        service
    };
}

import type { Operation } from "../api/Operation";
import {
    buildFindMyOperations,
    createFindMyKeyImportCoordinator,
    type FindMyKeyImporter,
    type FindMyKeyStatusReader
} from "../api/operations/findmyOperations";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { PrivateApiTransport } from "../private-api/PrivateApiTransport";
import { FindMyDevicesReader } from "./FindMyDevicesReader";
import { FindMyItemGroupsReader } from "./FindMyItemGroupsReader";
import { FindMyItemsReader } from "./FindMyItemsReader";
import { FindMyKeyManager } from "./FindMyKeyManager";
import { FindMyLauncher } from "./FindMyLauncher";
import { FindMyService } from "./FindMyService";

export interface FindMyCompositionOptions {
    transport: PrivateApiTransport;
    configStore: Pick<ConfigStore, "getConfig">;
    logger: Logger;
    keyDirectory: string;
    privateTemporaryDirectory: string;
    keyStatusReader?: FindMyKeyStatusReader;
    keyImporter?: FindMyKeyImporter;
}

export interface FindMyComposition {
    operations: Operation[];
    service: Service;
}

/** Compose Find My reads, key management, refresh operations, and background lifecycle. */
export function composeFindMy(options: FindMyCompositionOptions): FindMyComposition {
    const keys = new FindMyKeyManager(options.keyDirectory);
    const findmy = new FindMyService(
        options.transport,
        options.logger,
        options.privateTemporaryDirectory,
        undefined,
        undefined,
        undefined,
        keys
    );
    const launcher = new FindMyLauncher(options.logger);
    const keyStatusReader: FindMyKeyStatusReader = options.keyStatusReader ?? {
        getStatus: () => keys.getStatus()
    };
    const keyImporter = createFindMyKeyImportCoordinator(options.keyImporter ?? {
        importFromDir: sourceDir => keys.importFromDir(sourceDir)
    });
    const operations = buildFindMyOperations({
        findmy,
        devices: new FindMyDevicesReader(undefined, undefined, keys),
        items: new FindMyItemsReader(undefined, undefined, keys),
        itemGroups: new FindMyItemGroupsReader(undefined, undefined, keys),
        launcher,
        keyStatusReader,
        keyImporter
    });

    const service: Service = {
        name: "findmy",
        start: () => {
            const config = options.configStore.getConfig();
            if (config.openFindmyOnStartup ?? config.open_findmy_on_startup) {
                launcher.startStartupLaunch();
            }
            return findmy.start();
        },
        stop: async () => {
            const startupStop = launcher.stopStartupLaunch();
            try {
                await findmy.stop();
            } finally {
                await startupStop;
            }
        },
        health: (): HealthStatus =>
            findmy.isBackgroundRefreshActive()
                ? {
                      ok: true,
                      detail: "Find My background refresh lifecycle is active",
                      classification: { state: "healthy", requirement: "optional" }
                  }
                : {
                      ok: false,
                      detail: "Find My background refresh lifecycle is inactive",
                      classification: { state: "unhealthy", requirement: "optional" }
                  }
    };

    return { operations, service };
}

import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { readShellSettings, type ShellSettings } from "./shellSettings";

export interface ShellSettingsCompositionOptions {
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    getOnChanged: () => ((settings: ShellSettings) => void) | undefined;
}

export interface ShellSettingsComposition {
    readCurrent(): ShellSettings;
}

/** Compose the shell-owned settings snapshot and its one live canonical config reaction. */
export function composeShellSettings(
    options: ShellSettingsCompositionOptions
): ShellSettingsComposition {
    const readCurrent = (): ShellSettings =>
        readShellSettings(options.configStore.getConfig());

    options.configBus.on("config-changed", changes => {
        if (!changes.some(change => change.key === "hideDockIcon")) return;
        const onChanged = options.getOnChanged();
        if (!onChanged) return;
        return onChanged(readCurrent());
    });

    return { readCurrent };
}

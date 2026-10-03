import {
    isDeviceCredentialToken,
    SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE
} from "@bluebubbles/admin-contract";
import { composeApiAuth } from "../api/composeApiAuth";
import type { AuthConfig } from "../api/execute";
import {
    composeDownloadGrants,
    type DownloadGrantComposition
} from "../api/composeDownloadGrants";
import type { ConfigEvents } from "../config/ConfigService";
import type { Config } from "../config/configSchema";
import type { EventBus } from "../core/bus";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import { DeviceCredentialStore } from "../data/config-db/DeviceCredentialStore";

export interface BackendAccessRuntimeOptions {
    port?: number;
    password?: string;
    localAuthToken?: string;
    uiSessionToken?: string;
    bindAll?: boolean;
}

export interface BackendAccessCompositionOptions {
    runtimeOptions: BackendAccessRuntimeOptions;
    configStore: Pick<ConfigStore, "getConfig" | "verifySharedPassword" | "sharedPasswordGeneration">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    logger: Pick<Logger, "info">;
    applicationDatabaseConnection: ApplicationDatabaseConnection;
}

export interface BackendAccessComposition {
    config: Config;
    port: number;
    auth: AuthConfig;
    downloadGrants: DownloadGrantComposition;
    deviceCredentials: DeviceCredentialStore;
    bindHost: "0.0.0.0" | "127.0.0.1";
}

/** Only an actual historical proxy string can opt the primary listener into LAN exposure. */
export function isLanProxyMode(config: Pick<Config, "proxyService" | "proxy_service">): boolean {
    // A defined canonical value wins, including null as an explicit clear. Undefined remains the
    // internal deletion marker, so an absent/deleted canonical leaf may still use a healthy legacy
    // fallback. Non-string malformed runtime values remain fail-closed below.
    const proxyService = config.proxyService === undefined
        ? config.proxy_service
        : config.proxyService;
    return typeof proxyService === "string" && proxyService.toLowerCase() === "lan-url";
}

/** Compose the boot-scoped port/exposure policy and the live authentication authorities once. */
export function composeBackendAccess(
    options: BackendAccessCompositionOptions
): BackendAccessComposition {
    const { runtimeOptions, configStore, configBus, logger } = options;
    const config = configStore.getConfig();
    const port = runtimeOptions.port ?? config.socketPort;
    if (isDeviceCredentialToken(runtimeOptions.password)) {
        throw new Error(SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE);
    }
    const deviceCredentials = new DeviceCredentialStore(options.applicationDatabaseConnection);
    const persistedPasswordVerifier =
        runtimeOptions.password === undefined && configStore.verifySharedPassword
            ? (presented: string | undefined) => configStore.verifySharedPassword!(presented)
            : undefined;
    const auth = composeApiAuth({
        // Keep the original runtime options object live: an explicit override still wins, while a
        // packaged store verifies its non-recoverable authority without exposing its in-memory
        // change marker as a usable credential. Plain stores retain the test/headless fallback.
        readPassword: () =>
            runtimeOptions.password ?? (configStore.verifySharedPassword ? "" : configStore.getConfig().password),
        verifySharedPassword: persistedPasswordVerifier,
        readSharedPasswordGeneration: persistedPasswordVerifier
            ? () => configStore.sharedPasswordGeneration
            : undefined,
        localToken: runtimeOptions.localAuthToken,
        uiSessionToken: runtimeOptions.uiSessionToken,
        deviceCredentials
    });
    const downloadGrants = composeDownloadGrants({
        configBus,
        rotateOnPasswordChange: runtimeOptions.password === undefined
    });
    const lanMode = isLanProxyMode(config);
    const bindHost = runtimeOptions.bindAll || lanMode ? "0.0.0.0" : "127.0.0.1";
    if (lanMode && !runtimeOptions.bindAll) {
        logger.info("backend: listener exposure selected; listener=primary; exposure=lan");
    }

    return { config, port, auth, downloadGrants, deviceCredentials, bindHost };
}

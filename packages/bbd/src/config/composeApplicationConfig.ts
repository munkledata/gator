import path from "node:path";
import { EventBus } from "../core/bus";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    ApplicationDatabase,
    type ApplicationDatabaseConnection
} from "../data/config-db/ApplicationDatabase";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { DrizzleConfigStore } from "../data/config-db/DrizzleConfigStore";
import {
    LegacyMacKeychainSecretReader,
    MacKeychainSecretStore,
    type ReadOnlySecretStore,
    type SecretStore
} from "../data/config-db/SecretStore";
import { VaultedConfigStore } from "../data/config-db/VaultedConfigStore";
import { ConfigService, type ConfigEvents } from "./ConfigService";

export interface ApplicationConfigCompositionOptions {
    readonly directory: string;
    readonly secretStore?: SecretStore;
    /**
     * Optional read-only source for the old data key in the 'bluebubbles-server' service; never
     * receives writes or deletes.
     */
    readonly legacySecretStore?: ReadOnlySecretStore;
    readonly logger: Logger;
}

export interface ApplicationConfigComposition {
    readonly connection: ApplicationDatabaseConnection;
    readonly databaseService: Service;
    readonly configStore: ConfigStore;
    readonly configBus: EventBus<ConfigEvents>;
    readonly configService: ConfigService;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/** Own the application database and the live vaulted configuration boundary built on it. */
export async function composeApplicationConfig(
    options: ApplicationConfigCompositionOptions
): Promise<ApplicationConfigComposition> {
    const database = new ApplicationDatabase(path.join(options.directory, "config.db"));
    const close = (): void => database.close();

    try {
        // Long-lived credentials are encrypted in config.db with a data key protected by the
        // macOS Keychain. Creation awaits legacy plaintext migration and in-memory hydration before
        // any caller can read configuration; new/changed secrets fail closed if vaulting fails.
        const ownsProductionSecretStore = options.secretStore === undefined;
        const configStore = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection, fieldCount => {
                options.logger.warn(
                    `unsupported config fields moved to recovery storage; field_count=${fieldCount}`
                );
            }),
            options.secretStore ?? new MacKeychainSecretStore(),
            options.logger,
            options.legacySecretStore ??
                (ownsProductionSecretStore ? new LegacyMacKeychainSecretReader() : undefined)
        );
        const configBus = new EventBus<ConfigEvents>((_event, error) =>
            options.logger.error(
                `backend: event listener failed; bus=config; ${formatSafeErrorMetadata(error)}`
            )
        );
        const configService = new ConfigService(configStore, configBus, options.logger);
        // While saved credentials are locked, show application-database as Degraded so Service
        // Status says something is wrong. The vault has already logged a line starting
        // "config vault" that says why.
        const databaseService: Service = {
            name: database.name,
            start: () => database.start(),
            stop: () => database.stop(),
            health: () => {
                const status = database.health();
                if (!status.ok || configStore.secureStorageAvailable) return status;
                return {
                    ok: false,
                    detail: "saved credentials are locked because the macOS login Keychain was unavailable when Gator started; unlock it, then quit and reopen Gator",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
        };

        return {
            connection: database.connection,
            databaseService,
            configStore,
            configBus,
            configService,
            close
        };
    } catch (error) {
        // Preserve migration/vault composition failure while releasing the eagerly opened DB.
        try {
            close();
        } catch (cleanupError) {
            try {
                options.logger.warn(
                    `backend: composition cleanup failed; resource=${database.name}; ${formatSafeErrorMetadata(cleanupError)}`
                );
            } catch {
                // The composition failure remains authoritative even when diagnostics fail.
            }
        }
        throw error;
    }
}

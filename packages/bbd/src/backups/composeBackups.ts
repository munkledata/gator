import type { Operation } from "../api/Operation";
import { buildBackupOperations } from "../api/operations/backupOperations";
import { buildMessageBackupOperations } from "../api/operations/messageBackupOperations";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { DrizzleBackupRunStore } from "../message-backup/DrizzleBackupRunStore";
import {
    MessageBackupService,
    type MessageBackupSettings
} from "../message-backup/MessageBackupService";
import type { AppleScriptRunner } from "../messaging/appleScriptFallback";
import { OsascriptRunner } from "../messaging/OsascriptRunner";
import { DrizzleBackupStore } from "./DrizzleBackupStore";

export interface BackupCompositionOptions {
    connection: ApplicationDatabaseConnection;
    emitClientBackupEvent: (event: string, data: unknown) => void;
    /** Production live-config authority. */
    configStore?: Pick<ConfigStore, "getConfig">;
    /** Isolated-caller seam; when supplied it overrides configStore projection. */
    messageBackupSettings?: () => MessageBackupSettings;
    chatDbPath: string;
    attachmentRoot: string;
    temporaryDirectory: string;
    emitMessageBackupEvent: (event: string, data: unknown) => void;
    logger: Logger;
    runner?: AppleScriptRunner;
    /** How often Message Backup checks whether a scheduled run is due; omitted means once a minute. */
    messageBackupTickIntervalMs?: number;
}

export interface BackupComposition {
    operations: Operation[];
    service: Service;
}

/** Compose client blob backups and Message Backup while borrowing the shared application DB. */
export function composeBackups(options: BackupCompositionOptions): BackupComposition {
    let messageBackupSettings = options.messageBackupSettings;
    if (!messageBackupSettings) {
        const configStore = options.configStore;
        if (!configStore) throw new Error("message-backup settings authority is unavailable");
        messageBackupSettings = () => {
            const cfg = configStore.getConfig();
            return {
                enabled: Boolean(cfg.messageBackupEnabled),
                destinationType: cfg.messageBackupDestinationType,
                folderPath: cfg.messageBackupFolderPath,
                smbUrl: cfg.messageBackupSmbUrl,
                smbUsername: cfg.messageBackupSmbUsername,
                smbPassword: cfg.messageBackupSmbPassword,
                interval: cfg.messageBackupInterval,
                retainSnapshots: cfg.messageBackupRetainSnapshots
            };
        };
    }
    const runner = options.runner ?? new OsascriptRunner();
    const clientBackupOperations = buildBackupOperations({
        store: new DrizzleBackupStore(options.connection),
        emit: options.emitClientBackupEvent
    });
    const messageBackupService = new MessageBackupService({
        settings: messageBackupSettings,
        runStore: new DrizzleBackupRunStore(options.connection),
        chatDbPath: options.chatDbPath,
        attachmentRoot: options.attachmentRoot,
        tmpDir: options.temporaryDirectory,
        emit: options.emitMessageBackupEvent,
        logger: options.logger,
        runner,
        tickIntervalMs: options.messageBackupTickIntervalMs
    });

    return {
        operations: [
            ...clientBackupOperations,
            ...buildMessageBackupOperations({ service: messageBackupService })
        ],
        service: {
            name: "message-backup",
            start: () => messageBackupService.start(),
            stop: () => messageBackupService.stop(),
            health: () => messageBackupService.health()
        }
    };
}

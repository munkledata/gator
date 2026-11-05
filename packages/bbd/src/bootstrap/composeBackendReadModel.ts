import path from "node:path";
import {
    composeAttachmentReads,
    type AttachmentReadComposition
} from "../api/composeAttachmentReads";
import {
    composeChatBackgrounds,
    type ChatBackgroundComposition
} from "../api/composeChatBackgrounds";
import { composeStats, type StatsComposition } from "../api/composeStats";
import type { Logger } from "../core/logger";
import { AttachmentStreamer } from "../data/imessage/AttachmentStreamer";
import {
    composeChatDatabase,
    type ChatDatabaseComposition
} from "../data/imessage/composeChatDatabase";
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";

export interface BackendReadModelOptions {
    databasePath: string;
    messagesDirectory: string;
    userDataDirectory: string;
    privateTemporaryDirectory: string;
    /** The shell-checked gator-video-poster program; absent means no video previews. */
    videoPosterBinPath?: string;
    logger: Logger;
    registerEagerResource: (resource: BackendCompositionResource) => void;
    /** Live read of the `exposeAppleScreening` setting; omitted means always off. */
    exposeAppleScreening?: () => boolean;
}

export interface BackendReadModelComposition {
    chatDatabase: ChatDatabaseComposition;
    database: ChatDatabaseComposition["database"];
    unavailable: ChatDatabaseComposition["unavailable"];
    chatReader: ChatDatabaseComposition["chatReader"];
    handleReader: ChatDatabaseComposition["handleReader"];
    attachmentReader: ChatDatabaseComposition["attachmentReader"];
    messageReader: ChatDatabaseComposition["messageReader"];
    deletedMessageReader: ChatDatabaseComposition["deletedMessageReader"];
    stats: StatsComposition;
    attachmentReads: AttachmentReadComposition;
    chatBackgrounds: ChatBackgroundComposition;
}

/** Compose the eager chat.db owner and its immediate borrowed read-model consumers in order. */
export function composeBackendReadModel(
    options: BackendReadModelOptions
): BackendReadModelComposition {
    const chatDatabase = composeChatDatabase({
        databasePath: options.databasePath,
        logger: options.logger,
        exposeAppleScreening: options.exposeAppleScreening
    });
    const {
        database,
        unavailable,
        chatReader,
        handleReader,
        attachmentReader,
        messageReader,
        deletedMessageReader
    } = chatDatabase;
    options.registerEagerResource({
        name: chatDatabase.service.name,
        close: chatDatabase.close
    });

    const stats = composeStats({ database });
    // Derive each path only at its former child-composition point, after rollback owns chat.db.
    const attachmentReads = composeAttachmentReads({
        database,
        attachmentRoot: path.join(options.messagesDirectory, "Attachments"),
        privateTemporaryDirectory: options.privateTemporaryDirectory,
        audioCacheDirectory: path.join(options.userDataDirectory, "cache", "voice-audio"),
        videoPosterBinPath: options.videoPosterBinPath,
        logger: options.logger
    });
    const chatBackgrounds = composeChatBackgrounds({
        chatReader,
        messagesDirectory: options.messagesDirectory,
        cacheDirectory: path.join(options.userDataDirectory, "cache", "backgrounds"),
        groupPhotoAttachments: new AttachmentStreamer(database, path.join(options.messagesDirectory, "Attachments")),
        groupPhotoCacheDirectory: path.join(options.userDataDirectory, "cache", "group-photos")
    });

    return {
        chatDatabase,
        database,
        unavailable,
        chatReader,
        handleReader,
        attachmentReader,
        messageReader,
        deletedMessageReader,
        stats,
        attachmentReads,
        chatBackgrounds
    };
}

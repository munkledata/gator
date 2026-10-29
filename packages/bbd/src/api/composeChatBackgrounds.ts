import type { FastifyInstance } from "fastify";
import type { ChatReader } from "../data/imessage/ChatReader";
import type { AttachmentStreamer } from "../data/imessage/AttachmentStreamer";
import { mountChatBackgroundRoutes } from "./chatBackgroundRoutes";
import { mountGroupPhotoRoutes } from "./groupPhotoRoutes";
import type { AuthConfig } from "./execute";

export interface ChatBackgroundCompositionOptions {
    /** Borrowed chat reader; its database lifecycle remains with the backend data owner. */
    chatReader: ChatReader;
    messagesDirectory: string;
    cacheDirectory: string;
    /** Reads a group photo's attachment file; the Attachments-root checks live in the streamer. */
    groupPhotoAttachments: Pick<AttachmentStreamer, "openForRead">;
    groupPhotoCacheDirectory: string;
}

export interface ChatBackgroundComposition {
    mountRoutes(app: FastifyInstance, auth: AuthConfig): void;
}

/** Capture one background and group-photo lookup/file-root authority shared by every HTTP listener. */
export function composeChatBackgrounds(
    options: ChatBackgroundCompositionOptions
): ChatBackgroundComposition {
    return {
        mountRoutes: (app, auth) => {
            mountChatBackgroundRoutes(app, {
                chatReader: options.chatReader,
                messagesDir: options.messagesDirectory,
                cacheDir: options.cacheDirectory,
                auth
            });
            mountGroupPhotoRoutes(app, {
                chatReader: options.chatReader,
                attachments: options.groupPhotoAttachments,
                cacheDir: options.groupPhotoCacheDirectory,
                auth
            });
        }
    };
}

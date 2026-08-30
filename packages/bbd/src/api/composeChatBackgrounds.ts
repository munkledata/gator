import type { FastifyInstance } from "fastify";
import type { ChatReader } from "../data/imessage/ChatReader";
import { mountChatBackgroundRoutes } from "./chatBackgroundRoutes";
import type { AuthConfig } from "./execute";

export interface ChatBackgroundCompositionOptions {
    /** Borrowed chat reader; its database lifecycle remains with the backend data owner. */
    chatReader: ChatReader;
    messagesDirectory: string;
    cacheDirectory: string;
}

export interface ChatBackgroundComposition {
    mountRoutes(app: FastifyInstance, auth: AuthConfig): void;
}

/** Capture one background lookup/file-root authority shared by every HTTP listener. */
export function composeChatBackgrounds(
    options: ChatBackgroundCompositionOptions
): ChatBackgroundComposition {
    return {
        mountRoutes: (app, auth) =>
            mountChatBackgroundRoutes(app, {
                chatReader: options.chatReader,
                messagesDir: options.messagesDirectory,
                cacheDir: options.cacheDirectory,
                auth
            })
    };
}

import type DatabaseType from "better-sqlite3";
import type { Service } from "../../core/lifecycle";
import type { Logger } from "../../core/logger";
import { AttachmentReader } from "./AttachmentReader";
import { ChatReader } from "./ChatReader";
import { openChatDbOrEmpty } from "./connection";
import { DeletedMessageReader } from "./DeletedMessageReader";
import { HandleReader } from "./HandleReader";
import { MessageReader } from "./MessageReader";
import { introspectSchema } from "./schema";

export interface ChatDatabaseCompositionOptions {
    readonly databasePath: string;
    readonly logger: Logger;
}

export interface ChatDatabaseComposition {
    readonly database: DatabaseType.Database;
    readonly unavailable: boolean;
    readonly chatReader: ChatReader;
    readonly handleReader: HandleReader;
    readonly attachmentReader: AttachmentReader;
    readonly messageReader: MessageReader;
    readonly deletedMessageReader: DeletedMessageReader;
    readonly service: Service;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/** Own the read-only chat database, schema snapshot, and every reader sharing that handle. */
export function composeChatDatabase(
    options: ChatDatabaseCompositionOptions
): ChatDatabaseComposition {
    const { db: database, degraded: unavailable } = openChatDbOrEmpty(options.databasePath);
    const close = (): void => {
        if (database.open) database.close();
    };

    try {
        if (unavailable) {
            options.logger.warn(
                "backend: read path degraded; source=chat-database; outcome=unavailable"
            );
        }
        const schema = introspectSchema(database);
        const chatReader = new ChatReader(database, schema);
        const handleReader = new HandleReader(database, schema.handle);
        const attachmentReader = new AttachmentReader(database, schema.attachment);
        const messageReader = new MessageReader(database, schema.message);
        // Capability-gated on the macOS Recently Deleted schema. The same reader later seeds the
        // cursor's deletion mark so historical deletions do not replay on first use.
        const deletedMessageReader = new DeletedMessageReader(database);
        const service: Service = {
            name: "chat-database",
            // The handle opens eagerly so schema capabilities can compose the operation registry.
            start: () => {
                if (!database.open) throw new Error("chat database is closed");
            },
            stop: close,
            health: () => {
                if (unavailable) {
                    return {
                        ok: false,
                        detail: "chat database is unavailable",
                        classification: { state: "unhealthy", requirement: "required" }
                    };
                }
                if (!database.open) {
                    return {
                        ok: false,
                        detail: "chat database is closed",
                        classification: { state: "unhealthy", requirement: "required" }
                    };
                }
                return {
                    ok: true,
                    detail: "chat database is open",
                    classification: { state: "healthy", requirement: "required" }
                };
            }
        };

        return {
            database,
            unavailable,
            chatReader,
            handleReader,
            attachmentReader,
            messageReader,
            deletedMessageReader,
            service,
            close
        };
    } catch (error) {
        // Preserve the composition error while releasing the eagerly opened/fallback handle.
        try {
            close();
        } catch {
            // The composition failure is the startup authority.
        }
        throw error;
    }
}

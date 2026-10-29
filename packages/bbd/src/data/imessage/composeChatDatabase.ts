import Database from "better-sqlite3";
import { realpathSync, statSync } from "node:fs";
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
    /** Live read of the `exposeAppleScreening` setting; omitted means always off. */
    readonly exposeAppleScreening?: () => boolean;
}

export interface ChatDatabaseComposition {
    readonly database: Database.Database;
    readonly unavailable: boolean;
    readonly chatReader: ChatReader;
    readonly handleReader: HandleReader;
    readonly attachmentReader: AttachmentReader;
    readonly messageReader: MessageReader;
    readonly deletedMessageReader: DeletedMessageReader;
    readonly service: Service;
    /** Stable file identity of this exact opened source; replacement requires a new owner. */
    readSourceIdentity(): string;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/** Read the schema once and build every reader that shares this one database handle. */
function buildReaders(database: Database.Database, exposeAppleScreening: (() => boolean) | undefined) {
    const schema = introspectSchema(database);
    const screening = { exposeAppleScreening };
    return {
        chatReader: new ChatReader(database, schema, screening),
        handleReader: new HandleReader(database, schema.handle),
        attachmentReader: new AttachmentReader(database, schema.attachment),
        messageReader: new MessageReader(database, schema.message, screening),
        // Capability-gated on the macOS Recently Deleted schema. The same reader later seeds the
        // cursor's deletion mark so historical deletions do not replay on first use.
        deletedMessageReader: new DeletedMessageReader(database)
    };
}

/** Own the read-only chat database, schema snapshot, and every reader sharing that handle. */
export function composeChatDatabase(
    options: ChatDatabaseCompositionOptions
): ChatDatabaseComposition {
    const sourceIdentity = (): string => {
        const canonical = realpathSync(options.databasePath);
        const stat = statSync(canonical, { bigint: true });
        if (!stat.isFile()) throw new Error("chat database source is not a file");
        return JSON.stringify([canonical, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
    };
    let beforeOpen: string | null = null;
    try { beforeOpen = sourceIdentity(); } catch { /* legacy degraded startup remains available */ }
    let { db: database, degraded: unavailable } = openChatDbOrEmpty(options.databasePath);
    const close = (): void => {
        if (database.open) database.close();
    };

    try {
        if (unavailable) {
            options.logger.warn(
                "backend: read path degraded; source=chat-database; outcome=unavailable"
            );
        }
        let readers: ReturnType<typeof buildReaders>;
        try {
            readers = buildReaders(database, options.exposeAppleScreening);
        } catch (error) {
            // The empty fallback database should always work; if it does not, startup stops.
            if (unavailable) throw error;
            // chat.db opened but cannot be read (for example it is damaged or not a database).
            // Treat it like a missing chat.db: close the real file and use an empty in-memory
            // database, so only reading messages is unavailable until Gator restarts.
            database.close();
            database = new Database(":memory:");
            unavailable = true;
            readers = buildReaders(database, options.exposeAppleScreening);
            options.logger.warn(
                "backend: read path degraded; source=chat-database; outcome=unreadable"
            );
        }
        // Decided only now, so a chat.db that could not be read is never the message-state source.
        let openedIdentity: string | null = null;
        try { if (!unavailable && beforeOpen === sourceIdentity()) openedIdentity = beforeOpen; } catch { /* unavailable identity */ }
        const readSourceIdentity = (): string => {
            if (!database.open || openedIdentity === null || sourceIdentity() !== openedIdentity) {
                throw new Error("chat database source changed; restart required");
            }
            return openedIdentity;
        };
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
            ...readers,
            service,
            readSourceIdentity,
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

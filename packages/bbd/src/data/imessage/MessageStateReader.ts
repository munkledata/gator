import type Database from "better-sqlite3";
import { introspectTable, tableExists } from "./schema";
import {
    MessageStateError,
    type MessageStateDeletion,
    type MessageStateObservation,
    type MessageStateRestoreCandidate
} from "../config-db/MessageStateStore";
import { messageStateInteger } from "../../api/messageStateCursor";

const unavailable = () =>
    new MessageStateError(503, "message_state_unavailable", "message state source is unavailable");
const validGuid = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 8192;
const compareGuid = (left: string, right: string): number => Buffer.compare(Buffer.from(left), Buffer.from(right));

/** Strict authority for the new protocol. Legacy readers keep their existing degraded-read behavior. */
/** One GUID's standing in the source: active in exactly one chat, absent, or ambiguous. */
export type MessagePresence =
    | { guid: string; state: "active"; chatGuid: string }
    | { guid: string; state: "absent" | "ambiguous" };

export class MessageStateReader {
    readonly #db: Database.Database;
    readonly available: boolean;

    constructor(db: Database.Database) {
        this.#db = db;
        try {
            this.available = Object.entries({
                message: ["ROWID", "guid"],
                chat: ["ROWID", "guid"],
                chat_message_join: ["message_id", "chat_id"],
                chat_recoverable_message_join: ["message_id", "chat_id", "delete_date"]
            }).every(
                ([table, required]) =>
                    tableExists(db, table) && required.every(column => introspectTable(db, table).has(column))
            );
        } catch {
            this.available = false;
        }
    }

    readChangeToken(): string {
        if (!this.available || !this.#db.open) throw unavailable();
        try {
            return `${this.#db.pragma("data_version", { simple: true })}:${this.#db.pragma("schema_version", { simple: true })}:${this.#db.prepare("SELECT total_changes()").safeIntegers().pluck().get()}`;
        } catch {
            throw unavailable();
        }
    }

    /** All proof queries share one source snapshot; every candidate query has at most 250 binds. */
    readObservation(
        readCandidates: (afterGuid: string | null) => readonly MessageStateRestoreCandidate[]
    ): MessageStateObservation {
        if (!this.available || !this.#db.open) throw unavailable();
        try {
            return this.#db.transaction(() => {
                const raw = this.#db
                    .prepare(
                        `SELECT m.ROWID AS messageRowId,m.guid,c.guid AS chatGuid,r.delete_date AS deleteDate
                    FROM chat_recoverable_message_join r JOIN message m ON m.ROWID=r.message_id
                    LEFT JOIN chat c ON c.ROWID=r.chat_id ORDER BY m.guid,r.delete_date,r.chat_id`
                    )
                    .safeIntegers()
                    .all() as { messageRowId: bigint; guid: unknown; chatGuid: unknown; deleteDate: unknown }[];
                const deleted = new Map<string, MessageStateDeletion>();
                const rowIds = new Map<string, bigint>();
                for (const row of raw) {
                    if (
                        !validGuid(row.guid) ||
                        (row.chatGuid !== null && !validGuid(row.chatGuid)) ||
                        !messageStateInteger(row.deleteDate)
                    )
                        throw unavailable();
                    if (rowIds.has(row.guid) && rowIds.get(row.guid) !== row.messageRowId) throw unavailable();
                    rowIds.set(row.guid, row.messageRowId);
                    const previous = deleted.get(row.guid);
                    // One message GUID is one protocol entity, even if Apple retains several joins.
                    // A missing/ambiguous chat is metadata only; restoration still needs active membership.
                    deleted.set(row.guid, {
                        guid: row.guid,
                        chatGuid:
                            previous && previous.chatGuid !== row.chatGuid ? null : (row.chatGuid as string | null),
                        deleteDate:
                            previous && previous.deleteDate > row.deleteDate ? previous.deleteDate : row.deleteDate
                    });
                }
                const restored: MessageStateRestoreCandidate[] = [];
                let after: string | null = null;
                for (;;) {
                    const page = readCandidates(after);
                    if (page.length === 0) break;
                    if (
                        page.length > 500 ||
                        page.some(
                            (row, index) =>
                                !validGuid(row.guid) ||
                                (index === 0
                                    ? after !== null && compareGuid(row.guid, after) <= 0
                                    : compareGuid(row.guid, page[index - 1]!.guid) <= 0)
                        )
                    )
                        throw unavailable();
                    after = page.at(-1)!.guid;
                    const candidates = page.filter(row => !deleted.has(row.guid));
                    for (let start = 0; start < candidates.length; start += 250) {
                        const batch = candidates.slice(start, start + 250);
                        const active = this.#db
                            .prepare(
                                `SELECT m.messageRowId,m.guid,c.guid AS chatGuid,m.identityCount
                            FROM (SELECT ROWID AS messageRowId,guid,COUNT(*) OVER(PARTITION BY guid) AS identityCount
                                FROM message WHERE guid IN (${batch.map(() => "?").join(",")})) m
                            JOIN chat_message_join j ON j.message_id=m.messageRowId JOIN chat c ON c.ROWID=j.chat_id
                            WHERE NOT EXISTS(SELECT 1 FROM chat_recoverable_message_join r WHERE r.message_id=m.messageRowId)`
                            )
                            .safeIntegers()
                            .all(...batch.map(row => row.guid)) as {
                            messageRowId: bigint;
                            identityCount: bigint;
                            guid: unknown;
                            chatGuid: unknown;
                        }[];
                        const byGuid = new Map<string, { rowId: bigint; chats: Set<string> }>();
                        for (const row of active) {
                            if (!validGuid(row.guid) || !validGuid(row.chatGuid) || row.identityCount !== 1n)
                                throw unavailable();
                            const existing = byGuid.get(row.guid);
                            if (existing && existing.rowId !== row.messageRowId) throw unavailable();
                            const identity = existing ?? { rowId: row.messageRowId, chats: new Set<string>() };
                            identity.chats.add(row.chatGuid);
                            byGuid.set(row.guid, identity);
                        }
                        for (const row of batch) {
                            const activeIdentity = byGuid.get(row.guid);
                            if (activeIdentity && (row.chatGuid === null || activeIdentity.chats.has(row.chatGuid)))
                                restored.push(row);
                        }
                    }
                }
                return { deleted: [...deleted.values()], restored };
            })();
        } catch (error) {
            if (error instanceof MessageStateError) throw error;
            throw unavailable();
        }
    }

    /**
     * Name each GUID active in exactly one chat, absent (no source row, only Recently Deleted, or
     * no chat), or ambiguous (several source rows or several active chats), in request order. Call
     * inside one source snapshot; each statement binds at most 250 GUIDs.
     */
    readPresence(guids: readonly string[]): MessagePresence[] {
        if (!this.available || !this.#db.open) throw unavailable();
        try {
            const found = new Map<string, { identities: bigint; recoverable: boolean; chats: Set<string> }>();
            for (let start = 0; start < guids.length; start += 250) {
                const batch = guids.slice(start, start + 250);
                const rows = this.#db
                    .prepare(
                        `SELECT m.guid,m.identityCount,c.guid AS chatGuid,
                            EXISTS(SELECT 1 FROM chat_recoverable_message_join r WHERE r.message_id=m.messageRowId) AS recoverable
                        FROM (SELECT ROWID AS messageRowId,guid,COUNT(*) OVER(PARTITION BY guid) AS identityCount
                            FROM message WHERE guid IN (${batch.map(() => "?").join(",")})) m
                        LEFT JOIN chat_message_join j ON j.message_id=m.messageRowId
                        LEFT JOIN chat c ON c.ROWID=j.chat_id`
                    )
                    .safeIntegers()
                    .all(...batch) as { guid: unknown; identityCount: bigint; chatGuid: unknown; recoverable: bigint }[];
                for (const row of rows) {
                    if (!validGuid(row.guid) || (row.chatGuid !== null && !validGuid(row.chatGuid))) throw unavailable();
                    const entry = found.get(row.guid) ?? {
                        identities: row.identityCount,
                        recoverable: false,
                        chats: new Set<string>()
                    };
                    if (row.recoverable !== 0n) entry.recoverable = true;
                    if (row.chatGuid !== null) entry.chats.add(row.chatGuid as string);
                    found.set(row.guid, entry);
                }
            }
            return guids.map((guid): MessagePresence => {
                const entry = found.get(guid);
                if (!entry) return { guid, state: "absent" };
                if (entry.identities !== 1n) return { guid, state: "ambiguous" };
                if (entry.recoverable || entry.chats.size === 0) return { guid, state: "absent" };
                if (entry.chats.size !== 1) return { guid, state: "ambiguous" };
                return { guid, state: "active", chatGuid: [...entry.chats][0]! };
            });
        } catch (error) {
            if (error instanceof MessageStateError) throw error;
            throw unavailable();
        }
    }
}

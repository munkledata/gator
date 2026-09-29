import type DatabaseType from "better-sqlite3";
import type { StatsSnapshotV1 } from "@bluebubbles/protocol";
import { unixMsToAppleNanos } from "./appleConstants";
import { hasRecoverableMessageIdentity } from "./schema";

/** The reader owns every snapshot field except the API's validated range label. */
export type StatsSnapshot = Omit<StatsSnapshotV1, "range">;

/**
 * Home-screen stat queries against the read-only chat.db. Each query degrades to a
 * safe empty/zero result if the table/column isn't present (schema drift, or the
 * minimal DBs used in tests), so the UI shows 0 rather than crashing.
 */
export class StatsReader {
    readonly #db: DatabaseType.Database;
    readonly #hasRecoverableMessageIdentity: boolean;

    constructor(db: DatabaseType.Database) {
        this.#db = db;
        this.#hasRecoverableMessageIdentity = hasRecoverableMessageIdentity(db);
    }

    #visibleMessagePredicate(): string {
        return this.#hasRecoverableMessageIdentity
            ? "NOT EXISTS (" +
                  "SELECT 1 FROM chat_recoverable_message_join crmj " +
                  "WHERE crmj.message_id = message.ROWID" +
                  ")"
            : "1 = 1";
    }

    #safe<T>(fn: () => T, fallback: T): T {
        try {
            return fn();
        } catch {
            return fallback;
        }
    }

    #count(sql: string, params?: Record<string, number | string>): number {
        const statement = this.#db.prepare(sql);
        const row = (params ? statement.get(params) : statement.get()) as { c?: number } | undefined;
        return Number(row?.c ?? 0);
    }

    #snapshotMessageCount(afterAppleNanos: number | null): number {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            return this.#count(
                `SELECT COUNT(*) c FROM message WHERE ${this.#visibleMessagePredicate()}${cutoff}`,
                afterAppleNanos == null ? {} : { after: afterAppleNanos }
            );
        }, 0);
    }

    /** Count chats that own at least one ordinary, visible message in the selected range. */
    #snapshotChatCount(afterAppleNanos: number | null): number {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            return this.#count(
                `SELECT COUNT(DISTINCT chat.ROWID) c
                 FROM chat
                 JOIN chat_message_join cmj ON cmj.chat_id = chat.ROWID
                 JOIN message ON message.ROWID = cmj.message_id
                 WHERE ${this.#visibleMessagePredicate()}${cutoff}`,
                afterAppleNanos == null ? {} : { after: afterAppleNanos }
            );
        }, 0);
    }

    /**
     * Count distinct chat participants for chats active in the selected range. Using
     * chat_handle_join, rather than message.handle_id, includes participants in conversations
     * whose qualifying messages were all sent by the local user.
     */
    #snapshotHandleCount(afterAppleNanos: number | null): number {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            return this.#count(
                `SELECT COUNT(DISTINCT handle.ROWID) c
                 FROM handle
                 JOIN chat_handle_join chj ON chj.handle_id = handle.ROWID
                 JOIN chat_message_join cmj ON cmj.chat_id = chj.chat_id
                 JOIN message ON message.ROWID = cmj.message_id
                 WHERE ${this.#visibleMessagePredicate()}${cutoff}`,
                afterAppleNanos == null ? {} : { after: afterAppleNanos }
            );
        }, 0);
    }

    /**
     * Count attachments matching a fixed caller-owned predicate and linked to at least one
     * qualifying message. DISTINCT plus the correlated EXISTS prevents duplicate join rows or
     * links to multiple messages from inflating the result.
     */
    #snapshotAttachmentCount(
        afterAppleNanos: number | null,
        attachmentPredicate = "1 = 1",
        params: Record<string, number | string> = {}
    ): number {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            return this.#count(
                `SELECT COUNT(DISTINCT attachment.ROWID) c
                 FROM attachment
                 WHERE ${attachmentPredicate}
                   AND EXISTS (
                       SELECT 1
                       FROM message_attachment_join maj
                       JOIN message ON message.ROWID = maj.message_id
                       WHERE maj.attachment_id = attachment.ROWID
                         AND ${this.#visibleMessagePredicate()}${cutoff}
                   )`,
                {
                    ...params,
                    ...(afterAppleNanos == null ? {} : { after: afterAppleNanos })
                }
            );
        }, 0);
    }

    #snapshotTopGroup(afterAppleNanos: number | null): string {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            const row = this.#db
                .prepare(
                    `SELECT chat.display_name AS group_name, COUNT(DISTINCT message.ROWID) AS message_count
                     FROM chat
                     JOIN chat_message_join cmj ON cmj.chat_id = chat.ROWID
                     JOIN message ON message.ROWID = cmj.message_id
                     WHERE chat.display_name IS NOT NULL
                       AND chat.display_name != ''
                       AND ${this.#visibleMessagePredicate()}${cutoff}
                     GROUP BY chat.ROWID
                     ORDER BY message_count DESC, chat.ROWID ASC
                     LIMIT 1`
                )
                .get(afterAppleNanos == null ? {} : { after: afterAppleNanos }) as { group_name?: string } | undefined;
            return row?.group_name ?? "N/A";
        }, "N/A");
    }

    #snapshotBestFriend(afterAppleNanos: number | null): string {
        return this.#safe(() => {
            const cutoff = afterAppleNanos == null ? "" : " AND message.date >= @after";
            const row = this.#db
                .prepare(
                    `SELECT handle.id AS id, COUNT(message.ROWID) AS message_count
                     FROM message
                     JOIN handle ON handle.ROWID = message.handle_id
                     WHERE message.is_from_me = 0
                       AND ${this.#visibleMessagePredicate()}${cutoff}
                     GROUP BY handle.ROWID
                     ORDER BY message_count DESC, handle.ROWID ASC
                     LIMIT 1`
                )
                .get(afterAppleNanos == null ? {} : { after: afterAppleNanos }) as { id?: string } | undefined;
            return row?.id ?? "N/A";
        }, "N/A");
    }

    /**
     * Read every dashboard statistic against one SQLite read transaction and one exact cutoff.
     * `after` is Unix milliseconds at the API boundary; chat.db stores modern Apple/Cocoa
     * nanoseconds, so it is converted once before any query runs. Each cutoff is passed as a bound
     * parameter rather than interpolated into SQL.
     */
    snapshot(after: number | null = null): StatsSnapshot {
        const afterAppleNanos = after == null ? null : unixMsToAppleNanos(after);
        const fallback: StatsSnapshot = {
            after,
            messageCount: 0,
            chatCount: 0,
            handleCount: 0,
            attachmentCount: 0,
            imageCount: 0,
            videoCount: 0,
            locationCount: 0,
            topGroup: "N/A",
            bestFriend: "N/A"
        };
        const read = this.#db.transaction((): StatsSnapshot => ({
            after,
            messageCount: this.#snapshotMessageCount(afterAppleNanos),
            chatCount: this.#snapshotChatCount(afterAppleNanos),
            handleCount: this.#snapshotHandleCount(afterAppleNanos),
            attachmentCount: this.#snapshotAttachmentCount(afterAppleNanos),
            imageCount: this.#snapshotAttachmentCount(afterAppleNanos, "attachment.mime_type LIKE @mimePattern", {
                mimePattern: "image/%"
            }),
            videoCount: this.#snapshotAttachmentCount(afterAppleNanos, "attachment.mime_type LIKE @mimePattern", {
                mimePattern: "video/%"
            }),
            locationCount: this.#snapshotAttachmentCount(
                afterAppleNanos,
                "(attachment.mime_type = 'text/x-vlocation' OR attachment.uti = 'public.vlocation')"
            ),
            topGroup: this.#snapshotTopGroup(afterAppleNanos),
            bestFriend: this.#snapshotBestFriend(afterAppleNanos)
        }));
        return this.#safe(() => read(), fallback);
    }

    /** Total message count — a plain number (the box renders it directly, no transform). */
    messageCount(): number {
        return this.#safe(() => this.#count("SELECT COUNT(*) c FROM message"), 0);
    }

    /** Total chat count — a plain number. */
    chatCount(): number {
        return this.#safe(() => this.#count("SELECT COUNT(*) c FROM chat"), 0);
    }

    /** Total handle (registered iMessage number/email) count — a plain number. */
    handleCount(): number {
        return this.#safe(() => this.#count("SELECT COUNT(*) c FROM handle"), 0);
    }

    /** Total attachment count — [{ media_count }] (same shape as image/video). */
    attachmentCount(): { media_count: number }[] {
        return this.#safe(
            () => [{ media_count: this.#count("SELECT COUNT(*) c FROM attachment") }],
            [{ media_count: 0 }]
        );
    }

    /** Location attachments (shared/pinned locations) — [{ media_count }]. */
    locationCount(): { media_count: number }[] {
        return this.#safe(
            () => [
                {
                    media_count: this.#count(
                        "SELECT COUNT(*) c FROM attachment WHERE mime_type = 'text/x-vlocation' OR uti = 'public.vlocation'"
                    )
                }
            ],
            [{ media_count: 0 }]
        );
    }

    /** Image attachments — [{ media_count }] (summed by the box). */
    imageCount(): { media_count: number }[] {
        return this.#safe(
            () => [
                {
                    media_count: this.#count("SELECT COUNT(*) c FROM attachment WHERE mime_type LIKE 'image/%'")
                }
            ],
            [{ media_count: 0 }]
        );
    }

    videoCount(): { media_count: number }[] {
        return this.#safe(
            () => [
                {
                    media_count: this.#count("SELECT COUNT(*) c FROM attachment WHERE mime_type LIKE 'video/%'")
                }
            ],
            [{ media_count: 0 }]
        );
    }

    /** Top group chats by message count — [{ group_name, message_count }]. */
    groupMessageCounts(): { group_name: string; message_count: number }[] {
        return this.#safe(
            () =>
                this.#db
                    .prepare(
                        `SELECT c.display_name AS group_name, COUNT(cmj.message_id) AS message_count
                         FROM chat c
                         JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
                         WHERE c.display_name IS NOT NULL AND c.display_name != ''
                         GROUP BY c.ROWID
                         ORDER BY message_count DESC
                         LIMIT 25`
                    )
                    .all() as { group_name: string; message_count: number }[],
            []
        );
    }

    /** The most-messaged handle (the "best friend") — a display string. */
    bestFriend(): string {
        return this.#safe(() => {
            const row = this.#db
                .prepare(
                    `SELECT h.id AS id, COUNT(m.ROWID) AS c
                     FROM message m
                     JOIN handle h ON h.ROWID = m.handle_id
                     WHERE m.is_from_me = 0
                     GROUP BY h.ROWID
                     ORDER BY c DESC
                     LIMIT 1`
                )
                .get() as { id?: string } | undefined;
            return row?.id ?? "N/A";
        }, "N/A");
    }
}

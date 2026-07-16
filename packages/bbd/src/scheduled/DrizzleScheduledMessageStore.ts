import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, lte } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { scheduledMessagesTable } from "../data/config-db/tables";
import type {
    CreateScheduledMessage,
    Schedule,
    ScheduledMessage,
    ScheduledMessageStore,
    UpdateScheduledMessage
} from "./ScheduledMessage";

/**
 * Production scheduled-message store (better-sqlite3 via Drizzle). Typecheck-verified
 * here; the unit tests use {@link InMemoryScheduledMessageStore}. Shares the config DB
 * connection in main.ts.
 */
export class DrizzleScheduledMessageStore implements ScheduledMessageStore {
    readonly #db: BetterSQLite3Database;

    constructor(dbPath: string) {
        const sqlite = new Database(dbPath);
        sqlite.exec(
            `CREATE TABLE IF NOT EXISTS scheduled_messages (
                 id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL,
                 scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT
             );`
        );
        // Idempotently add the recurrence/fidelity columns to a table that predates them. SQLite
        // has no ADD COLUMN IF NOT EXISTS, so add each and swallow the "duplicate column" error.
        const addColumns: [string, string][] = [
            ["schedule", "TEXT"], ["subject", "TEXT"], ["method", "TEXT"], ["effect_id", "TEXT"],
            ["selected_message_guid", "TEXT"], ["part_index", "INTEGER"], ["sent_at", "INTEGER"],
            ["attachment_name", "TEXT"], ["attachment_data", "TEXT"]
        ];
        for (const [name, type] of addColumns) {
            try {
                sqlite.exec(`ALTER TABLE scheduled_messages ADD COLUMN ${name} ${type};`);
            } catch {
                /* column already exists */
            }
        }
        this.#db = drizzle(sqlite);
    }

    async create(input: CreateScheduledMessage): Promise<ScheduledMessage> {
        const msg: ScheduledMessage = {
            id: randomUUID(),
            chatGuid: input.chatGuid,
            text: input.text,
            scheduledFor: input.scheduledFor,
            status: "pending",
            createdAt: Date.now(),
            ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
            ...(input.subject !== undefined ? { subject: input.subject } : {}),
            ...(input.method !== undefined ? { method: input.method } : {}),
            ...(input.effectId !== undefined ? { effectId: input.effectId } : {}),
            ...(input.selectedMessageGuid !== undefined ? { selectedMessageGuid: input.selectedMessageGuid } : {}),
            ...(input.partIndex !== undefined ? { partIndex: input.partIndex } : {}),
            ...(input.attachmentName !== undefined ? { attachmentName: input.attachmentName } : {})
        };
        // attachmentData is intentionally not part of the domain object (never returned/wired); write
        // it straight to its column alongside the serialized row.
        this.#db.insert(scheduledMessagesTable).values({ ...toRow(msg), attachmentData: input.attachmentData ?? null }).run();
        return msg;
    }

    async update(id: string, patch: UpdateScheduledMessage): Promise<ScheduledMessage | null> {
        const existing = await this.get(id);
        if (!existing) return null;
        const updated: ScheduledMessage = {
            ...existing,
            ...(patch.chatGuid != null ? { chatGuid: patch.chatGuid } : {}),
            ...(patch.text != null ? { text: patch.text } : {}),
            ...(patch.scheduledFor != null ? { scheduledFor: patch.scheduledFor } : {}),
            ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
            ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
            ...(patch.method !== undefined ? { method: patch.method } : {}),
            ...(patch.effectId !== undefined ? { effectId: patch.effectId } : {}),
            ...(patch.selectedMessageGuid !== undefined ? { selectedMessageGuid: patch.selectedMessageGuid } : {}),
            ...(patch.partIndex !== undefined ? { partIndex: patch.partIndex } : {}),
            ...(patch.attachmentName !== undefined ? { attachmentName: patch.attachmentName } : {})
        };
        // Only overwrite the attachment bytes when the caller supplied new ones; toRow omits the
        // column, so an untouched update leaves the stored attachment as-is.
        const row =
            patch.attachmentData !== undefined ? { ...toRow(updated), attachmentData: patch.attachmentData } : toRow(updated);
        this.#db.update(scheduledMessagesTable).set(row).where(eq(scheduledMessagesTable.id, id)).run();
        return updated;
    }

    async reschedule(id: string, nextScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null> {
        const existing = await this.get(id);
        if (!existing) return null;
        const updated: ScheduledMessage = { ...existing, scheduledFor: nextScheduledFor, status: "pending", sentAt };
        delete updated.error;
        this.#db.update(scheduledMessagesTable).set(toRow(updated)).where(eq(scheduledMessagesTable.id, id)).run();
        return updated;
    }

    async list(): Promise<ScheduledMessage[]> {
        return this.#db.select().from(scheduledMessagesTable).all().map(rowToMessage);
    }

    async get(id: string): Promise<ScheduledMessage | undefined> {
        const row = this.#db.select().from(scheduledMessagesTable).where(eq(scheduledMessagesTable.id, id)).get();
        return row ? rowToMessage(row) : undefined;
    }

    async delete(id: string): Promise<boolean> {
        const res = this.#db.delete(scheduledMessagesTable).where(eq(scheduledMessagesTable.id, id)).run();
        return res.changes > 0;
    }

    async due(nowMs: number): Promise<ScheduledMessage[]> {
        return this.#db
            .select()
            .from(scheduledMessagesTable)
            .where(and(eq(scheduledMessagesTable.status, "pending"), lte(scheduledMessagesTable.scheduledFor, nowMs)))
            .all()
            .map(rowToMessage);
    }

    async claim(id: string): Promise<boolean> {
        // Atomic compare-and-set: UPDATE ... SET status='sending' WHERE id=? AND status='pending'.
        // SQLite serializes the statement, so exactly one of two overlapping ticks gets
        // changes===1; the loser sees 0 and skips, which is the real lock against double-send
        // (audit F11). A component-level guard alone can't prevent two ticks racing the same row.
        const res = this.#db
            .update(scheduledMessagesTable)
            .set({ status: "sending" })
            .where(and(eq(scheduledMessagesTable.id, id), eq(scheduledMessagesTable.status, "pending")))
            .run();
        return res.changes === 1;
    }

    async resetStuck(): Promise<number> {
        // Recover rows orphaned in `sending` by a crash mid-send: put them back to `pending`
        // so the next tick re-claims them. Run once at startup.
        const res = this.#db
            .update(scheduledMessagesTable)
            .set({ status: "pending" })
            .where(eq(scheduledMessagesTable.status, "sending"))
            .run();
        return res.changes;
    }

    async markSent(id: string): Promise<void> {
        this.#db
            .update(scheduledMessagesTable)
            .set({ status: "sent", sentAt: Date.now() })
            .where(eq(scheduledMessagesTable.id, id))
            .run();
    }

    async markFailed(id: string, error: string): Promise<void> {
        this.#db
            .update(scheduledMessagesTable)
            .set({ status: "failed", error })
            .where(eq(scheduledMessagesTable.id, id))
            .run();
    }

    async getAttachmentData(id: string): Promise<string | undefined> {
        const row = this.#db
            .select({ data: scheduledMessagesTable.attachmentData })
            .from(scheduledMessagesTable)
            .where(eq(scheduledMessagesTable.id, id))
            .get();
        return row?.data ?? undefined;
    }
}

/** Serialize a message to its DB row (schedule → JSON; undefined optional fields → null). */
function toRow(msg: ScheduledMessage): typeof scheduledMessagesTable.$inferInsert {
    return {
        id: msg.id,
        chatGuid: msg.chatGuid,
        text: msg.text,
        scheduledFor: msg.scheduledFor,
        status: msg.status,
        createdAt: msg.createdAt,
        error: msg.error ?? null,
        schedule: msg.schedule ? JSON.stringify(msg.schedule) : null,
        subject: msg.subject ?? null,
        method: msg.method ?? null,
        effectId: msg.effectId ?? null,
        selectedMessageGuid: msg.selectedMessageGuid ?? null,
        partIndex: msg.partIndex ?? null,
        sentAt: msg.sentAt ?? null,
        attachmentName: msg.attachmentName ?? null
        // attachmentData is deliberately omitted: the domain object never carries the bytes, so an
        // update() built from toRow() leaves the stored attachment_data column untouched.
    };
}

function rowToMessage(row: typeof scheduledMessagesTable.$inferSelect): ScheduledMessage {
    let schedule: Schedule | undefined;
    if (row.schedule) {
        try {
            const parsed = JSON.parse(row.schedule) as Schedule;
            if (parsed && (parsed.type === "once" || parsed.type === "recurring")) schedule = parsed;
        } catch {
            /* malformed → treat as one-time */
        }
    }
    return {
        id: row.id,
        chatGuid: row.chatGuid,
        text: row.text,
        scheduledFor: row.scheduledFor,
        status: row.status,
        createdAt: row.createdAt,
        ...(row.error != null ? { error: row.error } : {}),
        ...(schedule ? { schedule } : {}),
        ...(row.subject != null ? { subject: row.subject } : {}),
        ...(row.method != null ? { method: row.method } : {}),
        ...(row.effectId != null ? { effectId: row.effectId } : {}),
        ...(row.selectedMessageGuid != null ? { selectedMessageGuid: row.selectedMessageGuid } : {}),
        ...(row.partIndex != null ? { partIndex: row.partIndex } : {}),
        ...(row.sentAt != null ? { sentAt: row.sentAt } : {}),
        ...(row.attachmentName != null ? { attachmentName: row.attachmentName } : {})
        // attachmentData intentionally not mapped — the bytes stay server-side (getAttachmentData).
    };
}

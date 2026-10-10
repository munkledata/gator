import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, getTableColumns, lte, ne, notExists, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
    isCanonicalBase64,
    ScheduledMessageMethodSchema,
    ScheduledMessageResultSchema,
    ScheduledMessageUuidSchema,
    ScheduledMessageScheduleResultSchema,
    ScheduledUnixMillisecondsSchema
} from "@bluebubbles/admin-contract";
import { scheduledMessagesTable } from "../data/config-db/tables";
import {
    appleScriptCannotHonor,
    scheduledAttachmentUpdate,
    ScheduledMessageInFlightError,
    ScheduledMessageNotEditableError,
    type CreateScheduledMessage,
    type ScheduledMessageClaim,
    type ScheduledMessageFinalStateAssertion,
    type ScheduledMessage,
    type ScheduledMessageStore,
    type UpdateScheduledMessage
} from "./ScheduledMessage";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";

const PERSISTED_SCHEDULE_JSON_MAX_CODE_UNITS = 4_096;
// Conservative storage prefilter only; the exact code-unit policy below remains authoritative.
const PERSISTED_SCHEDULE_JSON_MAX_STORAGE_BYTES = PERSISTED_SCHEDULE_JSON_MAX_CODE_UNITS * 4;
const PERSISTED_ATTACHMENT_DATA_MAX_ASCII_BYTES = 1_048_576;

// Domain reads need only preserve the attachment pair's null/non-null relationship. Projecting a
// presence sentinel prevents stored base64 (including a corrupt oversized value) from crossing the
// SQLite-to-JavaScript boundary before the one intentional send-time read below.
const SCHEDULED_MESSAGE_READ_PROJECTION = {
    ...getTableColumns(scheduledMessagesTable),
    schedule: sql<string | null>`
        CASE
            WHEN ${scheduledMessagesTable.schedule} IS NULL THEN NULL
            WHEN typeof(${scheduledMessagesTable.schedule}) = 'text' THEN
                CASE
                    WHEN length(CAST(${scheduledMessagesTable.schedule} AS BLOB))
                        <= ${PERSISTED_SCHEDULE_JSON_MAX_STORAGE_BYTES}
                        THEN ${scheduledMessagesTable.schedule}
                    ELSE NULL
                END
            ELSE NULL
        END
    `.as("schedule_admitted"),
    attachmentData: sql<string | null>`
        CASE
            WHEN ${scheduledMessagesTable.attachmentData} IS NULL THEN NULL
            ELSE ''
        END
    `.as("attachment_data_presence")
};

const ADMITTED_ATTACHMENT_DATA_STORAGE_SQL = sql<boolean>`
    typeof(${scheduledMessagesTable.attachmentData}) = 'text'
    AND length(CAST(${scheduledMessagesTable.attachmentData} AS BLOB)) BETWEEN 1
        AND ${PERSISTED_ATTACHMENT_DATA_MAX_ASCII_BYTES}
`;

// A successful claim reads one row once. SQLite CASE evaluation is lazy: only an explicit
// narrow-attachment row can return private bytes. Legacy or malformed methods remain inert: reads
// skip such a row, so it is never claimed, written or sent.
const SCHEDULED_MESSAGE_CLAIM_PROJECTION = {
    ...SCHEDULED_MESSAGE_READ_PROJECTION,
    claimedAttachmentData: sql<string | null>`
        CASE
            WHEN ${scheduledMessagesTable.attachmentName} IS NULL THEN NULL
            WHEN ${scheduledMessagesTable.method} IS NULL
                OR ${scheduledMessagesTable.method} <> 'narrow-attachment' THEN NULL
            WHEN ${ADMITTED_ATTACHMENT_DATA_STORAGE_SQL}
                THEN ${scheduledMessagesTable.attachmentData}
            ELSE NULL
        END
    `.as("claimed_attachment_data")
};

function isAdmittedAttachmentData(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length <= PERSISTED_ATTACHMENT_DATA_MAX_ASCII_BYTES &&
        isCanonicalBase64(value)
    );
}

function requireAdmittedAttachmentData(value: unknown): string {
    if (!isAdmittedAttachmentData(value)) {
        throw new TypeError("scheduled attachment data must be canonical base64 no larger than 1 MiB");
    }
    return value;
}

function requireScheduledDestination(value: unknown): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError("scheduled message destination must be a nonempty string");
    }
    return value;
}

function requireScheduledText(value: unknown): string {
    if (typeof value !== "string") {
        throw new TypeError("scheduled message text must be a string");
    }
    return value;
}

function requireScheduledAttachmentName(value: unknown): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError("scheduled attachment name must be a nonempty string");
    }
    return value;
}

function requireScheduledAttachmentPair(hasName: boolean, hasData: boolean): void {
    if (hasName !== hasData) {
        throw new TypeError("scheduled attachment name and data must both be present or absent");
    }
}

type ScheduledStringFidelityField = "subject" | "effectId" | "selectedMessageGuid";

function requireScheduledStringFidelity(field: ScheduledStringFidelityField, value: unknown): string {
    if (typeof value !== "string") {
        throw new TypeError(`scheduled message ${field} must be a string`);
    }
    return value;
}

function requireScheduledPartIndex(value: unknown): number {
    const parsed = ScheduledMessageResultSchema.shape.partIndex.safeParse(value);
    if (!parsed.success || typeof parsed.data !== "number") {
        throw new TypeError("scheduled message partIndex must be an integer");
    }
    return parsed.data;
}

function requireScheduledStatus(value: unknown): ScheduledMessage["status"] {
    const parsed = ScheduledMessageResultSchema.shape.status.safeParse(value);
    if (!parsed.success) {
        throw new TypeError("persisted scheduled message has an invalid status");
    }
    return parsed.data;
}

function requireScheduledSentAt(value: unknown): number {
    const parsed = ScheduledMessageResultSchema.shape.sentAt.safeParse(value);
    if (!parsed.success || typeof parsed.data !== "number") {
        throw new TypeError("persisted scheduled message has an invalid sent_at value");
    }
    return parsed.data;
}

function requireScheduledCreatedAt(value: unknown): number {
    const parsed = ScheduledUnixMillisecondsSchema.safeParse(value);
    if (!parsed.success) {
        throw new TypeError("scheduled message created_at must be a nonnegative integer");
    }
    return parsed.data;
}

function requireScheduledError(value: unknown): string {
    const parsed = ScheduledMessageResultSchema.shape.error.safeParse(value);
    if (!parsed.success || typeof parsed.data !== "string") {
        throw new TypeError("persisted scheduled message has an invalid error value");
    }
    return parsed.data;
}

function requireScheduledMethod(value: unknown): NonNullable<ScheduledMessage["method"]> {
    const parsed = ScheduledMessageMethodSchema.safeParse(value);
    if (!parsed.success) {
        throw new TypeError("scheduled message method must be private-api, apple-script, or narrow-attachment");
    }
    return parsed.data;
}

function requireScheduledContent(text: string, attachmentName: string | undefined): void {
    if (text.length === 0 && attachmentName === undefined) {
        throw new TypeError("scheduled message must contain text or an attachment");
    }
}

/**
 * Production scheduled-message store (better-sqlite3 via Drizzle). Typecheck-verified
 * here; the unit tests use {@link InMemoryScheduledMessageStore}. Schema and connection
 * ownership belong to ApplicationDatabase.
 */
export class DrizzleScheduledMessageStore implements ScheduledMessageStore {
    readonly #db: BetterSQLite3Database;
    readonly #now: () => number;
    readonly #onUnreadableRows: ((count: number) => void) | undefined;

    constructor(
        database: ApplicationDatabaseConnection,
        opts: {
            now?: () => number;
            /** Called by every due() with how many due rows could not be read and were skipped (often 0). */
            onUnreadableRows?: (count: number) => void;
        } = {}
    ) {
        this.#db = database.drizzle;
        this.#now = opts.now ?? (() => Date.now());
        this.#onUnreadableRows = opts.onUnreadableRows;
    }

    async create(input: CreateScheduledMessage): Promise<ScheduledMessage> {
        const chatGuid = requireScheduledDestination(input.chatGuid);
        const messageText = requireScheduledText(input.text);
        const attachmentName =
            input.attachmentName === undefined ? undefined : requireScheduledAttachmentName(input.attachmentName);
        const attachmentData =
            input.attachmentData === undefined ? null : requireAdmittedAttachmentData(input.attachmentData);
        requireScheduledAttachmentPair(attachmentName !== undefined, attachmentData !== null);
        requireScheduledContent(messageText, attachmentName);
        const subject =
            input.subject === undefined ? undefined : requireScheduledStringFidelity("subject", input.subject);
        const effectId =
            input.effectId === undefined ? undefined : requireScheduledStringFidelity("effectId", input.effectId);
        const selectedMessageGuid =
            input.selectedMessageGuid === undefined
                ? undefined
                : requireScheduledStringFidelity("selectedMessageGuid", input.selectedMessageGuid);
        const partIndex = input.partIndex === undefined ? undefined : requireScheduledPartIndex(input.partIndex);
        const method = input.method === undefined ? undefined : requireScheduledMethod(input.method);
        const createdAt = requireScheduledCreatedAt(this.#now());
        const msg: ScheduledMessage = {
            id: randomUUID(),
            chatGuid,
            text: messageText,
            scheduledFor: input.scheduledFor,
            status: "pending",
            createdAt,
            ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
            ...(subject !== undefined ? { subject } : {}),
            ...(method !== undefined ? { method } : {}),
            ...(effectId !== undefined ? { effectId } : {}),
            ...(selectedMessageGuid !== undefined ? { selectedMessageGuid } : {}),
            ...(partIndex !== undefined ? { partIndex } : {}),
            ...(attachmentName !== undefined ? { attachmentName } : {})
        };
        // attachmentData is intentionally not part of the domain object (never returned/wired); write
        // it straight to its column alongside the serialized row.
        this.#db
            .insert(scheduledMessagesTable)
            .values({ ...toRow(msg), attachmentData })
            .run();
        return msg;
    }

    async update(
        id: string,
        patch: UpdateScheduledMessage,
        assertFinalState?: ScheduledMessageFinalStateAssertion
    ): Promise<ScheduledMessage | null> {
        const attachment = scheduledAttachmentUpdate(patch);
        const chatGuid = patch.chatGuid != null ? requireScheduledDestination(patch.chatGuid) : undefined;
        const messageText = patch.text != null ? requireScheduledText(patch.text) : undefined;
        const replacementAttachmentData =
            attachment.kind === "replace" ? requireAdmittedAttachmentData(attachment.data) : undefined;
        const replacementAttachmentName =
            attachment.kind === "replace" ? requireScheduledAttachmentName(attachment.name) : undefined;
        const subject =
            patch.subject === undefined ? undefined : requireScheduledStringFidelity("subject", patch.subject);
        const effectId =
            patch.effectId === undefined ? undefined : requireScheduledStringFidelity("effectId", patch.effectId);
        const selectedMessageGuid =
            patch.selectedMessageGuid === undefined
                ? undefined
                : requireScheduledStringFidelity("selectedMessageGuid", patch.selectedMessageGuid);
        const partIndex = patch.partIndex === undefined ? undefined : requireScheduledPartIndex(patch.partIndex);
        const method = patch.method === undefined ? undefined : requireScheduledMethod(patch.method);
        const values: Partial<typeof scheduledMessagesTable.$inferInsert> = {
            ...(chatGuid !== undefined ? { chatGuid } : {}),
            ...(messageText !== undefined ? { text: messageText } : {}),
            ...(patch.scheduledFor != null ? { scheduledFor: patch.scheduledFor } : {}),
            ...(patch.schedule !== undefined ? { schedule: JSON.stringify(patch.schedule) } : {}),
            ...(subject !== undefined ? { subject } : {}),
            ...(method !== undefined ? { method } : {}),
            ...(effectId !== undefined ? { effectId } : {}),
            ...(selectedMessageGuid !== undefined ? { selectedMessageGuid } : {}),
            ...(partIndex !== undefined ? { partIndex } : {}),
            ...(attachment.kind === "remove" ? { attachmentName: null, attachmentData: null } : {}),
            ...(attachment.kind === "replace"
                ? { attachmentName: replacementAttachmentName, attachmentData: replacementAttachmentData }
                : {})
        };

        // Write only editable columns. Writing a whole row assembled by a prior SELECT could restore
        // a stale `pending` status after claim() changed it to `sending`, making the same occurrence
        // eligible for a second dispatch. The first UPDATE reserves SQLite's writer before the
        // merged result is asserted, so a thrown assertion rolls every edited column back atomically.
        return this.#db.transaction(tx => {
            if (Object.keys(values).length > 0) {
                const result = tx
                    .update(scheduledMessagesTable)
                    .set(values)
                    .where(and(eq(scheduledMessagesTable.id, id), eq(scheduledMessagesTable.status, "pending")))
                    .run();
                if (result.changes !== 1) {
                    const afterNoChange = tx
                        .select(SCHEDULED_MESSAGE_READ_PROJECTION)
                        .from(scheduledMessagesTable)
                        .where(eq(scheduledMessagesTable.id, id))
                        .get();
                    if (afterNoChange?.status !== "pending") {
                        if (afterNoChange) throw new ScheduledMessageNotEditableError();
                        return null;
                    }
                    // SQLite normally reports a matched no-op UPDATE as one change, but retain
                    // correct idempotent-edit behavior if that connection setting ever differs.
                    const unchanged = rowToMessage(afterNoChange);
                    assertFinalState?.(unchanged);
                    requireScheduledContent(unchanged.text, unchanged.attachmentName);
                    return unchanged;
                }
            }
            const row = tx
                .select(SCHEDULED_MESSAGE_READ_PROJECTION)
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            if (row && row.status !== "pending") throw new ScheduledMessageNotEditableError();
            if (!row) return null;
            const updated = rowToMessage(row);
            assertFinalState?.(updated);
            requireScheduledContent(updated.text, updated.attachmentName);
            return updated;
        });
    }

    async reschedule(
        id: string,
        claimedScheduledFor: number,
        nextScheduledFor: number,
        sentAt: number
    ): Promise<ScheduledMessage | null> {
        // Lifecycle writes own only lifecycle columns. This avoids overwriting a content edit that
        // linearized after a prior read but before recurrence was re-armed.
        return this.#db.transaction(tx => {
            const result = tx
                .update(scheduledMessagesTable)
                .set({ scheduledFor: nextScheduledFor, status: "pending", sentAt, error: null })
                .where(
                    and(
                        eq(scheduledMessagesTable.id, id),
                        eq(scheduledMessagesTable.status, "sending"),
                        eq(scheduledMessagesTable.scheduledFor, claimedScheduledFor)
                    )
                )
                .run();
            if (result.changes !== 1) return null;
            const row = tx
                .select(SCHEDULED_MESSAGE_READ_PROJECTION)
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            return row ? admittedRowToMessage(row) : null;
        });
    }

    async list(): Promise<ScheduledMessage[]> {
        const rows = this.#db.select(SCHEDULED_MESSAGE_READ_PROJECTION).from(scheduledMessagesTable).all();
        return readableRowsToMessages(rows).messages;
    }

    async get(id: string): Promise<ScheduledMessage | undefined> {
        const row = this.#db
            .select(SCHEDULED_MESSAGE_READ_PROJECTION)
            .from(scheduledMessagesTable)
            .where(eq(scheduledMessagesTable.id, id))
            .get();
        if (!row) return undefined;
        // A row this version cannot read is answered like a missing one: 404, not 500.
        return readableRowsToMessages([row]).messages[0];
    }

    async delete(id: string): Promise<boolean> {
        return this.#db.transaction(tx => {
            const result = tx
                .delete(scheduledMessagesTable)
                .where(and(eq(scheduledMessagesTable.id, id), ne(scheduledMessagesTable.status, "sending")))
                .run();
            if (result.changes > 0) return true;
            const current = tx
                .select({ status: scheduledMessagesTable.status })
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            if (current?.status === "sending") throw new ScheduledMessageInFlightError();
            return false;
        });
    }

    async deleteAll(): Promise<number> {
        // The NOT EXISTS condition makes "none are sending" and DELETE one atomic statement. If a
        // dispatch already owns any row, remove nothing and report a conflict; partial "delete all"
        // success would falsely imply that an in-flight message had been cancelled.
        return this.#db.transaction(tx => {
            const sending = tx
                .select({ id: scheduledMessagesTable.id })
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.status, "sending"));
            const result = tx.delete(scheduledMessagesTable).where(notExists(sending)).run();
            if (result.changes === 0) {
                const inFlight = tx
                    .select({ id: scheduledMessagesTable.id })
                    .from(scheduledMessagesTable)
                    .where(eq(scheduledMessagesTable.status, "sending"))
                    .get();
                if (inFlight) {
                    throw new ScheduledMessageInFlightError(
                        "cannot delete scheduled messages while a dispatch is in progress"
                    );
                }
            }
            return result.changes;
        });
    }

    async due(nowMs: number): Promise<ScheduledMessage[]> {
        const rows = this.#db
            .select(SCHEDULED_MESSAGE_READ_PROJECTION)
            .from(scheduledMessagesTable)
            .where(and(eq(scheduledMessagesTable.status, "pending"), lte(scheduledMessagesTable.scheduledFor, nowMs)))
            .all();
        const { messages, unreadableCount } = readableRowsToMessages(rows);
        try {
            this.#onUnreadableRows?.(unreadableCount);
        } catch {
            // Reporting is best-effort and must never stop the readable messages from sending.
        }
        return messages;
    }

    async claim(id: string, nowMs: number): Promise<ScheduledMessageClaim | null> {
        // The conditional write and read share one SQLite transaction. The UPDATE obtains the
        // write lock before the SELECT, so another connection cannot edit/delete the claimed row
        // between them. Including scheduled_for in the predicate also closes this race:
        // due() reads an id -> an edit moves it into the future -> claim() must skip it.
        return this.#db.transaction(tx => {
            const result = tx
                .update(scheduledMessagesTable)
                .set({ status: "sending" })
                .where(
                    and(
                        eq(scheduledMessagesTable.id, id),
                        eq(scheduledMessagesTable.status, "pending"),
                        lte(scheduledMessagesTable.scheduledFor, nowMs)
                    )
                )
                .run();
            if (result.changes !== 1) return null;
            const row = tx
                .select(SCHEDULED_MESSAGE_CLAIM_PROJECTION)
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            if (!row) return null;
            const message = admittedRowToMessage(row);
            if (!message.attachmentName || (message.method === "apple-script" && appleScriptCannotHonor(message))) {
                return { message };
            }
            const attachmentData: unknown = row.claimedAttachmentData;
            return {
                message,
                ...(isAdmittedAttachmentData(attachmentData) ? { attachmentData } : {})
            };
        });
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

    async markSent(id: string, claimedScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null> {
        return this.#db.transaction(tx => {
            const result = tx
                .update(scheduledMessagesTable)
                .set({ status: "sent", sentAt })
                .where(
                    and(
                        eq(scheduledMessagesTable.id, id),
                        eq(scheduledMessagesTable.status, "sending"),
                        eq(scheduledMessagesTable.scheduledFor, claimedScheduledFor)
                    )
                )
                .run();
            if (result.changes !== 1) return null;
            const row = tx
                .select(SCHEDULED_MESSAGE_READ_PROJECTION)
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            return row ? admittedRowToMessage(row) : null;
        });
    }

    async markFailed(id: string, claimedScheduledFor: number, error: string): Promise<ScheduledMessage | null> {
        return this.#db.transaction(tx => {
            const result = tx
                .update(scheduledMessagesTable)
                .set({ status: "failed", error })
                .where(
                    and(
                        eq(scheduledMessagesTable.id, id),
                        eq(scheduledMessagesTable.status, "sending"),
                        eq(scheduledMessagesTable.scheduledFor, claimedScheduledFor)
                    )
                )
                .run();
            if (result.changes !== 1) return null;
            const row = tx
                .select(SCHEDULED_MESSAGE_READ_PROJECTION)
                .from(scheduledMessagesTable)
                .where(eq(scheduledMessagesTable.id, id))
                .get();
            return row ? admittedRowToMessage(row) : null;
        });
    }

    async releaseClaim(id: string, claimedScheduledFor: number): Promise<boolean> {
        // One conditional write: only the exact claimed occurrence, still sending, goes back to
        // pending, so a stale caller can never reopen another occurrence or a finished row.
        const result = this.#db
            .update(scheduledMessagesTable)
            .set({ status: "pending" })
            .where(
                and(
                    eq(scheduledMessagesTable.id, id),
                    eq(scheduledMessagesTable.status, "sending"),
                    eq(scheduledMessagesTable.scheduledFor, claimedScheduledFor)
                )
            )
            .run();
        return result.changes === 1;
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
    const persistedId: unknown = row.id;
    const id = ScheduledMessageUuidSchema.safeParse(persistedId);
    if (!id.success) {
        throw new TypeError("persisted scheduled message has an invalid identifier");
    }
    const status = requireScheduledStatus(row.status);
    const createdAt = requireScheduledCreatedAt(row.createdAt);
    const chatGuid = requireScheduledDestination(row.chatGuid);
    const messageText = requireScheduledText(row.text);
    const persistedAttachmentName: unknown = row.attachmentName;
    const persistedAttachmentData: unknown = row.attachmentData;
    requireScheduledAttachmentPair(persistedAttachmentName !== null, persistedAttachmentData !== null);
    const attachmentName =
        persistedAttachmentName === null ? undefined : requireScheduledAttachmentName(persistedAttachmentName);
    const subject = row.subject === null ? undefined : requireScheduledStringFidelity("subject", row.subject);
    const effectId = row.effectId === null ? undefined : requireScheduledStringFidelity("effectId", row.effectId);
    const selectedMessageGuid =
        row.selectedMessageGuid === null
            ? undefined
            : requireScheduledStringFidelity("selectedMessageGuid", row.selectedMessageGuid);
    const partIndex = row.partIndex === null ? undefined : requireScheduledPartIndex(row.partIndex);
    const sentAt = row.sentAt === null ? undefined : requireScheduledSentAt(row.sentAt);
    const error = row.error === null ? undefined : requireScheduledError(row.error);
    const method = row.method === null ? undefined : requireScheduledMethod(row.method);
    const persistedScheduledFor: unknown = row.scheduledFor;
    const scheduledFor = ScheduledUnixMillisecondsSchema.safeParse(persistedScheduledFor);
    if (!scheduledFor.success) {
        throw new TypeError("persisted scheduled message has an invalid scheduled_for value");
    }
    let schedule: ScheduledMessage["schedule"];
    const scheduleJson: unknown = row.schedule;
    if (typeof scheduleJson === "string" && scheduleJson.length <= PERSISTED_SCHEDULE_JSON_MAX_CODE_UNITS) {
        try {
            const parsed = ScheduledMessageScheduleResultSchema.safeParse(JSON.parse(scheduleJson));
            if (parsed.success) schedule = parsed.data;
        } catch {
            /* malformed → treat as one-time */
        }
    }
    return {
        id: id.data,
        chatGuid,
        text: messageText,
        scheduledFor: scheduledFor.data,
        status,
        createdAt,
        ...(error !== undefined ? { error } : {}),
        ...(schedule ? { schedule } : {}),
        ...(subject !== undefined ? { subject } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(effectId !== undefined ? { effectId } : {}),
        ...(selectedMessageGuid !== undefined ? { selectedMessageGuid } : {}),
        ...(partIndex !== undefined ? { partIndex } : {}),
        ...(sentAt !== undefined ? { sentAt } : {}),
        ...(attachmentName !== undefined ? { attachmentName } : {})
        // attachmentData intentionally not mapped — the private bytes exist only in a claim result.
    };
}

function admittedRowToMessage(row: typeof scheduledMessagesTable.$inferSelect): ScheduledMessage {
    const message = rowToMessage(row);
    requireScheduledContent(message.text, message.attachmentName);
    return message;
}

/**
 * Read rows one at a time. A row this version cannot read (for example one an older version saved
 * with a method this version does not know) is skipped and counted instead of failing the whole
 * read, so one bad row cannot hide or stop every other scheduled message. Nothing is written to a
 * skipped row: it stays pending, hidden and unsent.
 */
function readableRowsToMessages(rows: readonly (typeof scheduledMessagesTable.$inferSelect)[]): {
    messages: ScheduledMessage[];
    unreadableCount: number;
} {
    const messages: ScheduledMessage[] = [];
    let unreadableCount = 0;
    for (const row of rows) {
        try {
            messages.push(admittedRowToMessage(row));
        } catch {
            unreadableCount += 1;
        }
    }
    return { messages, unreadableCount };
}

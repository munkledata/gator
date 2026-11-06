import Database from "better-sqlite3";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";
import { isRcsProviderEpoch, isRcsSourceId } from "./rcsProviderIdentity";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, desc, getTableColumns, isNull, notInArray, or, sql } from "drizzle-orm";
import type { HealthStatus } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import {
    rcsConversationsTable,
    rcsMessagesTable,
    rcsAttachmentsTable,
    rcsReactionsTable,
    rcsCursorTable,
    rcsSyncStateTable
} from "./rcsTables";
import type {
    CachedRcsSidecarMessage,
    RcsSidecarAttachment,
    RcsSidecarConversation,
    RcsSidecarMessage,
    RcsSidecarReaction
} from "./rcsTypes";
import { classifyRcsSidecarMessageCore, RCS_MESSAGE_STATUSES } from "./rcsMessageClassification";
import { statusRank } from "./rcsGap";
import {
    exactRcsAttemptCorrelation,
    isRcsOwnTmpId,
    mintRcsOwnTmpId,
    type RcsTmpIdShape,
    rcsTmpIdShape,
    parseRcsAttemptCorrelation,
    rcsContentKey,
    rcsMediaKind,
    type RcsAttemptCorrelation,
    type RcsSendContent
} from "./rcsAttemptCorrelation";
import { openOwnerOnlySqlite, type OwnerOnlySqliteHandle } from "../data/config-db/ownerOnlySqlite";
import { fsyncOwnerOnlyDirectory, removeOwnerOnlyFile, renameOwnerOnlyFile } from "../core/ownerOnlyFs";
import {
    createOrUpgradeRcsSchema,
    enableWalMode,
    prepareSqliteChild,
    prepareSqlitePath,
    type PreparedSqlitePath
} from "./rcsCacheSchema";

interface OpenedRcsDatabase {
    storage: PreparedSqlitePath;
    owner: OwnerOnlySqliteHandle;
    sqlite: Database.Database;
    db: BetterSQLite3Database;
}

export interface RcsCacheStoreOptions {
    /** Server clock used for trusted cache age; defaults to Date.now. */
    now?: () => number;
    /** Message metadata retention from first server receipt. Default 90 days. */
    retentionMs?: number;
    /** Global retained-message ceiling. Default 50,000. */
    maxMessages?: number;
}

export interface RcsCacheRetentionResult {
    ageRemoved: number;
    countRemoved: number;
    messagesRemoved: number;
    dependentRowsRemoved: number;
    conversationsRemoved: number;
    remainingMessages: number;
    failed: boolean;
    /**
     * Retention steps for the tables an older Gator does not have that could not run (the table is
     * missing or damaged), so their rows were not pruned. Counts only; the retention service reports
     * metadata retention as degraded while it is above 0.
     */
    optionalTablesSkipped: number;
}

export interface RcsCacheClearResult {
    conversationsRemoved: number;
    messagesRemoved: number;
    attachmentsRemoved: number;
    reactionsRemoved: number;
    journalRowsRemoved: number;
    cursorsRemoved: number;
    syncStatesRemoved: number;
    /**
     * How many of the short tmp id and attachment parts tables the clear could not empty. Only a
     * damaged or tampered file causes this; everything else is still cleared, and the file swap
     * replaces both.
     */
    optionalTablesSkipped: number;
}

/**
 * Say in one id-free line that a clear skipped a short tmp id or attachment parts table it could not
 * empty. The clear itself worked, so a logging failure never turns it into a failed one.
 */
export function reportSkippedClearTables(
    logger: Pick<Logger, "warn">,
    clear: "unpair" | "new-pairing",
    result: Pick<RcsCacheClearResult, "optionalTablesSkipped">
): void {
    if (result.optionalTablesSkipped === 0) return;
    try {
        logger.warn(
            `rcs cache: a newer table could not be emptied; clear=${clear}; skipped=${result.optionalTablesSkipped}`
        );
    } catch {
        // A logging failure must not fail a clear that worked.
    }
}

export type RcsPhoneEpochDisposition = "current" | "reset-required";

const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_MESSAGES = 50_000;
const SQLITE_COMPANION_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const INVALID_CONVERSATION_SNAPSHOT_MESSAGE = "invalid RCS conversation snapshot";
const PAUSED_CONVERSATION_WRITE_MESSAGE = "RCS conversation cache writes are paused";
const INVALID_MESSAGE_SNAPSHOT_MESSAGE = "invalid RCS message snapshot";
const INVALID_REACTION_SNAPSHOT_MESSAGE = "invalid RCS reaction snapshot";
const INVALID_BACKFILL_CURSOR_STATE_MESSAGE = "invalid RCS backfill cursor state";
const INVALID_RCS_PHONE_EPOCH_RESET_MESSAGE = "invalid RCS phone epoch reset";
const INVALID_RCS_FORWARD_WATERMARK_MESSAGE = "invalid RCS forward watermark";
const INVALID_RCS_DISCOVERY_PROBE_MESSAGE = "invalid RCS discovery probe";
const INVALID_RCS_SWEEP_RESULT_MESSAGE = "invalid RCS sweep result";
// Empty means "identity unknown" and would suppress the reconciler's fail-closed epoch reset.
const INVALID_PERSISTED_RCS_PHONE_ID = "\u0000";
const ADMITTED_RCS_CONVERSATION_IDENTITY_SQL = sql<boolean>`
    typeof(${rcsConversationsTable.id}) = 'text'
    AND ${rcsConversationsTable.id} <> ''
`;
const ADMITTED_RCS_CONVERSATION_TIMESTAMP_SQL = sql<boolean>`
    typeof(${rcsConversationsTable.lastTsMs}) = 'integer'
    AND ${rcsConversationsTable.lastTsMs} >= 0
    AND ${rcsConversationsTable.lastTsMs} <= ${Number.MAX_SAFE_INTEGER}
`;
const ADMITTED_RCS_CONVERSATION_TYPE_SQL = sql<boolean>`
    typeof(${rcsConversationsTable.type}) = 'text'
`;
const ADMITTED_RCS_CONVERSATION_FLAG_PAIR_SQL = sql<boolean>`
    typeof(${rcsConversationsTable.isGroup}) = 'integer'
    AND ${rcsConversationsTable.isGroup} IN (0, 1)
    AND typeof(${rcsConversationsTable.unread}) = 'integer'
    AND ${rcsConversationsTable.unread} IN (0, 1)
`;
const ADMITTED_RCS_CONVERSATION_DISPLAY_TEXT_SQL = sql<boolean>`
    (
        ${rcsConversationsTable.name} IS NULL
        OR typeof(${rcsConversationsTable.name}) = 'text'
    )
    AND (
        ${rcsConversationsTable.snippet} IS NULL
        OR typeof(${rcsConversationsTable.snippet}) = 'text'
    )
`;
const ADMITTED_RCS_CONVERSATION_PARTICIPANT_STORAGE_SQL = sql<boolean>`
    typeof(${rcsConversationsTable.participantsJson}) = 'text'
`;
// The six conversation checks above, which a stored conversation row must pass to be read. A query
// spreads the list into and(...) after any conditions of its own, as in
// and(eq(...), ...ADMITTED_RCS_CONVERSATION_ROW_CHECKS).
const ADMITTED_RCS_CONVERSATION_ROW_CHECKS = [
    ADMITTED_RCS_CONVERSATION_IDENTITY_SQL,
    ADMITTED_RCS_CONVERSATION_TIMESTAMP_SQL,
    ADMITTED_RCS_CONVERSATION_TYPE_SQL,
    ADMITTED_RCS_CONVERSATION_FLAG_PAIR_SQL,
    ADMITTED_RCS_CONVERSATION_DISPLAY_TEXT_SQL,
    ADMITTED_RCS_CONVERSATION_PARTICIPANT_STORAGE_SQL
] as const;
const ADMITTED_RCS_MESSAGE_IDENTITY_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.id}) = 'text'
    AND ${rcsMessagesTable.id} <> ''
    AND typeof(${rcsMessagesTable.convId}) = 'text'
    AND ${rcsMessagesTable.convId} <> ''
`;
const ADMITTED_RCS_MESSAGE_TYPE_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.type}) = 'text'
    AND ${rcsMessagesTable.type} IN ('SMS', 'MMS', 'RCS')
`;
const ADMITTED_RCS_MESSAGE_TEXT_SQL = sql<boolean>`
    (
        ${rcsMessagesTable.text} IS NULL
        OR typeof(${rcsMessagesTable.text}) = 'text'
    )
`;
const ADMITTED_RCS_MESSAGE_SENDER_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.sender}) = 'text'
`;
const ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.tsMs}) = 'integer'
    AND ${rcsMessagesTable.tsMs} >= 0
    AND ${rcsMessagesTable.tsMs} <= ${Number.MAX_SAFE_INTEGER}
`;
const ADMITTED_RCS_MESSAGE_STATUS_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.status}) = 'text'
    AND ${rcsMessagesTable.status} IN ('sending', 'sent', 'delivered', 'read', 'failed', 'received')
    AND (
        ${rcsMessagesTable.statusRaw} IS NULL
        OR typeof(${rcsMessagesTable.statusRaw}) = 'text'
    )
`;
const ADMITTED_RCS_MESSAGE_DIRECTION_SQL = sql<boolean>`
    typeof(${rcsMessagesTable.senderIsMe}) = 'integer'
    AND ${rcsMessagesTable.senderIsMe} IN (0, 1)
`;
// The seven message checks above. getMessage, listMessages, countMessages and the attachment
// parent-message join (used by getAttachments and getAttachment) apply all seven by spreading the
// list into and(...). Other message reads apply fewer of these checks or none, for example
// repairOrphanedConversations' three shorter lists, the existing-row reads in
// #upsertClassifiedMessage and upsertMessageFromSweep, getOutboundAttempt and the startup seeding
// SQL in seedForwardState (rcsCacheSchema.ts). Adding the missing checks there would change which
// rows those reads accept.
const ADMITTED_RCS_MESSAGE_ROW_CHECKS = [
    ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
    ADMITTED_RCS_MESSAGE_TYPE_SQL,
    ADMITTED_RCS_MESSAGE_TEXT_SQL,
    ADMITTED_RCS_MESSAGE_SENDER_SQL,
    ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
    ADMITTED_RCS_MESSAGE_STATUS_SQL,
    ADMITTED_RCS_MESSAGE_DIRECTION_SQL
] as const;
const ADMITTED_RCS_ATTACHMENT_SQL = sql<boolean>`
    typeof(${rcsAttachmentsTable.messageId}) = 'text'
    AND ${rcsAttachmentsTable.messageId} <> ''
    AND typeof(${rcsAttachmentsTable.mediaId}) = 'text'
    AND ${rcsAttachmentsTable.mediaId} <> ''
    AND (
        ${rcsAttachmentsTable.mimeType} IS NULL
        OR typeof(${rcsAttachmentsTable.mimeType}) = 'text'
    )
    AND (
        ${rcsAttachmentsTable.fileName} IS NULL
        OR typeof(${rcsAttachmentsTable.fileName}) = 'text'
    )
    AND (
        ${rcsAttachmentsTable.sizeBytes} IS NULL
        OR (
            typeof(${rcsAttachmentsTable.sizeBytes}) = 'integer'
            AND ${rcsAttachmentsTable.sizeBytes} >= 0
            AND ${rcsAttachmentsTable.sizeBytes} <= ${Number.MAX_SAFE_INTEGER}
        )
    )
    AND (
        ${rcsAttachmentsTable.decryptionKey} IS NULL
        OR typeof(${rcsAttachmentsTable.decryptionKey}) = 'text'
    )
`;
const ADMITTED_RCS_ATTACHMENT_PARENT_MESSAGE_SQL = and(
    eq(rcsMessagesTable.id, rcsAttachmentsTable.messageId),
    ...ADMITTED_RCS_MESSAGE_ROW_CHECKS
);
const RCS_ATTACHMENT_SELECTION = {
    messageId: rcsAttachmentsTable.messageId,
    mediaId: rcsAttachmentsTable.mediaId,
    mimeType: rcsAttachmentsTable.mimeType,
    fileName: rcsAttachmentsTable.fileName,
    sizeBytes: rcsAttachmentsTable.sizeBytes,
    decryptionKey: rcsAttachmentsTable.decryptionKey
};
const ADMITTED_RCS_BACKFILL_CURSOR_SQL = sql<boolean>`
    typeof(${rcsCursorTable.convId}) = 'text'
    AND ${rcsCursorTable.convId} <> ''
    AND (
        ${rcsCursorTable.cursor} IS NULL
        OR (
            typeof(${rcsCursorTable.cursor}) = 'text'
            AND ${rcsCursorTable.cursor} <> ''
        )
    )
    AND typeof(${rcsCursorTable.backfilledComplete}) = 'integer'
    AND ${rcsCursorTable.backfilledComplete} IN (0, 1)
    AND (
        ${rcsCursorTable.backfilledComplete} = 0
        OR ${rcsCursorTable.cursor} IS NULL
    )
`;

interface ConversationPersistenceRow {
    id: string;
    type: string;
    name: string | null;
    participantsJson: string;
    isGroup: number;
    snippet: string | null;
    lastTsMs: number;
    unread: number;
}

interface AdmittedPersistedRcsAttachmentRow {
    messageId: string;
    mediaId: string;
    mimeType: string | null;
    fileName: string | null;
    sizeBytes: number | null;
    decryptionKey: string | null;
}

interface AdmittedRcsBackfillCursorRow {
    convId: string;
    cursor: string | null;
    backfilledComplete: number;
}

/** The value when it passes isRcsSourceId (a conversation, message or media id), otherwise undefined. */
function sourceIdOrUndefined(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

/** Whether a stored correlation names one exact attempt (a v2 envelope), not just a temp id. */
function isExactCorrelation(value: string | null): boolean {
    return value !== null && exactRcsAttemptCorrelation(parseRcsAttemptCorrelation(value)) !== undefined;
}

/**
 * Whether `incoming` names the exact attempt of the same send `stored` knew only by its temp id: a
 * stored value without an attempt id and the same tempGuid. Anything else is a different send.
 */
function refinesStoredCorrelation(stored: string, incoming: string): boolean {
    const before = parseRcsAttemptCorrelation(stored);
    const after = exactRcsAttemptCorrelation(parseRcsAttemptCorrelation(incoming));
    return (
        before !== undefined && before.attemptGuid === undefined && after !== undefined && after.tempGuid === before.tempGuid
    );
}

/** Tries before minting gives up; a 12-digit collision is already vanishingly rare. */
const OUTBOUND_TMP_ID_MINT_TRIES = 3;
/** How long after its hand-off to gator-rcs a send's record may still take Google's copy. */
const SEND_RECORD_LINK_WINDOW_MS = 30 * 60_000;
/**
 * How long before a send's hand-off its copy's own timestamp (the phone's clock) may be: enough for
 * a small clock difference, never enough for an old identical message read from history.
 */
const SEND_RECORD_COPY_LEAD_MS = 5 * 60_000;
/** The statuses one of our sends can have; gator-rcs reports every tombstone as `received`. */
const LINKABLE_COPY_STATUSES: ReadonlySet<string> = new Set(["sending", "sent", "delivered", "read", "failed"]);

/**
 * What looking for the send of one of our own messages found (see RcsCacheStore.#claimSendRecord):
 * the attempt envelope of the send it linked to, or undefined when it found none. `caption` is true
 * when it took a captioned file's caption record, which links nothing (the caption is a message of
 * its own) but is the send's expected copy, so it counts as linked.
 */
interface SendRecordLookup {
    correlation: string | undefined;
    caption?: true;
}

/**
 * The fingerprint of no words: what a file's own copy carries, since Google returns a captioned
 * file's caption as a message of its own (device check of Gator 2.0.38, 2026-10-29).
 */
const NO_WORDS_CONTENT_KEY = rcsContentKey("");
/** The tmp_id of a captioned file's caption record is the file's own short tmp id plus this. */
const CAPTION_RECORD_SUFFIX = ":caption";
/**
 * The state of an open caption record. Older builds look only for 'open', so they never take one;
 * pending, linked and closed are spelled as for any record.
 */
const OPEN_CAPTION_STATE = "open-caption";

/**
 * The send-link columns of a new rcs_outbound_tmp_ids row (see RcsCacheStore.mintOutboundTmpId): a
 * text's record opens when it is minted, a file's stays pending until its hand-off, and a row
 * without content has none, like the rows Gator 2.0.36 writes. A file's record has the fingerprint
 * of no words whatever its caption, because its copy carries none.
 */
function sendRecordColumns(content: RcsSendContent | undefined, mintedAtMs: number) {
    if (content === undefined) return { contentKey: null, mediaKind: null, linkState: null, handedAtMs: null };
    if (content.mimeType === undefined) {
        return { contentKey: rcsContentKey(content.text), mediaKind: "", linkState: "open", handedAtMs: mintedAtMs };
    }
    return {
        contentKey: NO_WORDS_CONTENT_KEY,
        mediaKind: rcsMediaKind(content.mimeType),
        linkState: "pending",
        handedAtMs: null
    };
}

/**
 * The fingerprint and file kind of a file send's caption record, or undefined for a text, a file
 * without a caption, or a caption of white space only (its fingerprint is that of no words).
 */
function captionRecordColumns(content: RcsSendContent | undefined) {
    if (content?.mimeType === undefined) return undefined;
    const contentKey = rcsContentKey(content.text);
    if (contentKey === NO_WORDS_CONTENT_KEY) return undefined;
    return { contentKey, mediaKind: rcsMediaKind(content.mimeType) };
}

function stringOrUndefined(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    return value;
}

/** A stored 0/1 flag as a boolean, or undefined for any other stored value. */
function booleanFromSqliteFlag(value: unknown): boolean | undefined {
    if (value === 0) return false;
    if (value === 1) return true;
    return undefined;
}

/** A nullable text column: NULL reads back as "", a string as itself, anything else as undefined. */
function persistedTextOrUndefined(value: unknown): string | undefined {
    if (value === null) return "";
    return stringOrUndefined(value);
}

function classifyRcsConversationParticipants(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || utilTypes.isProxy(value)) return undefined;
    const participants: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
        const item = Object.getOwnPropertyDescriptor(value, String(index));
        if (!item || !Object.hasOwn(item, "value") || typeof item.value !== "string") return undefined;
        participants.push(item.value);
    }
    return participants;
}

function projectPersistedRcsConversationParticipants(value: unknown): string[] | undefined {
    if (typeof value !== "string") return undefined;
    try {
        return classifyRcsConversationParticipants(JSON.parse(value) as unknown);
    } catch {
        return undefined;
    }
}

function isNonnegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function classifyRcsMessageIdentity(
    messageID: unknown,
    conversationID: unknown
): Pick<RcsSidecarMessage, "messageID" | "conversationID"> | undefined {
    if (!isRcsSourceId(messageID)) return undefined;
    if (!isRcsSourceId(conversationID)) return undefined;
    return { messageID, conversationID };
}

type AdmittedRcsMessageType = "SMS" | "MMS" | "RCS";

function classifyRcsMessageType(value: unknown): AdmittedRcsMessageType | undefined {
    if (value === "SMS" || value === "MMS" || value === "RCS") return value;
    return undefined;
}

function classifyRcsMessageStatusPair(
    status: unknown,
    statusRaw: unknown
): Pick<RcsSidecarMessage, "status" | "statusRaw"> | undefined {
    if (typeof status !== "string" || !RCS_MESSAGE_STATUSES.has(status)) return undefined;
    if (typeof statusRaw !== "string") return undefined;
    return { status, statusRaw };
}

/**
 * The rcs_conversations row for one conversation, as rows have always been stored: an empty name or
 * snippet becomes NULL and the two flags become 0 or 1. Every caller passes a conversation that was
 * already checked (see RcsCacheStore.upsertConversation), so only the id is checked again. The id is
 * the row's key: one that isRcsSourceId refuses could reach SQLite as another conversation's id (a
 * lone surrogate becomes U+FFFD) and overwrite that row, and no read check could catch it. It reads
 * the id once, so the row holds the same id it checked.
 */
function conversationRow(conv: RcsSidecarConversation): ConversationPersistenceRow {
    const conversationID = conv.conversationID;
    if (!isRcsSourceId(conversationID)) throw new Error(INVALID_CONVERSATION_SNAPSHOT_MESSAGE);
    return {
        id: conversationID,
        type: conv.type,
        name: conv.name ? conv.name : null,
        participantsJson: JSON.stringify(conv.participants),
        isGroup: conv.isGroup ? 1 : 0,
        snippet: conv.lastMessageSnippet ? conv.lastMessageSnippet : null,
        lastTsMs: conv.lastMessageTimestampMs,
        unread: conv.unread ? 1 : 0
    };
}

function classifyPersistedRcsBackfillCursorRow(
    convId: unknown,
    cursor: unknown,
    backfilledComplete: unknown
): AdmittedRcsBackfillCursorRow | undefined {
    const admittedConvId = sourceIdOrUndefined(convId);
    if (!admittedConvId) return undefined;
    if (cursor !== null && (typeof cursor !== "string" || cursor.length === 0)) return undefined;
    if (backfilledComplete !== 0 && backfilledComplete !== 1) return undefined;
    if (backfilledComplete === 1 && cursor !== null) return undefined;
    return { convId: admittedConvId, cursor, backfilledComplete };
}

/** What one conversation's sweep reports to {@link RcsCacheStore.recordSweep}. */
export interface RcsSweepResult {
    outcome: "clean" | "capped" | "error" | "cooldown";
    newMax?: number;
    newMaxTsMs?: number;
    deep?: boolean;
    now: number;
    nextAttemptAt?: number;
    attempts?: number;
    error?: string | null;
    /** Where a capped walk stopped, so the next sweep resumes. Null clears it. */
    gapCursor?: string | null;
}

/**
 * The parameters {@link RcsCacheStore.recordSweep}'s SQL uses for one sweep result, or undefined
 * when the result breaks one of the rules below. An optional field that is missing or null counts
 * as 0 (the numbers), false (deep) or null (error and gapCursor). The reconciler builds each result
 * as an object literal, so the fields are read directly.
 */
function sweepRow(convId: string, result: RcsSweepResult) {
    if (!isRcsSourceId(convId)) return undefined;
    // A result that is not an object gets the same error as any other bad result.
    if (typeof result !== "object" || result === null) return undefined;
    const { outcome, now } = result;
    const newMax = result.newMax ?? 0;
    const newTs = result.newMaxTsMs ?? 0;
    const nextAt = result.nextAttemptAt ?? 0;
    const attempts = result.attempts ?? 0;
    const deep = result.deep ?? false;
    const error = result.error ?? null;
    const gapCursor = result.gapCursor ?? null;

    if (outcome !== "clean" && outcome !== "capped" && outcome !== "error" && outcome !== "cooldown") {
        return undefined;
    }
    // Every time, message id and count is a whole number between 0 and Number.MAX_SAFE_INTEGER.
    for (const value of [now, newMax, newTs, nextAt, attempts]) {
        if (!Number.isSafeInteger(value) || value < 0) return undefined;
    }
    if (typeof deep !== "boolean") return undefined;
    if (error !== null && typeof error !== "string") return undefined;
    if (gapCursor !== null && (typeof gapCursor !== "string" || gapCursor.length === 0)) return undefined;
    // Only a clean sweep may stamp the 24h deep-sweep time.
    if (deep && outcome !== "clean") return undefined;
    // A clean sweep leaves nothing to resume, so it has no gap cursor and no backoff time.
    if (outcome === "clean" && (gapCursor !== null || nextAt !== 0)) return undefined;
    // Clean and capped sweeps did not fail, so they carry no failure count and no error.
    if ((outcome === "clean" || outcome === "capped") && (attempts !== 0 || error !== null)) return undefined;

    // Only a clean sweep with a newMax above 0 may raise the watermark (recordSweep's SQL also
    // requires it to be above the stored one). Every other result passes 0 for newMax and newTs.
    const advance = outcome === "clean" && newMax > 0;
    return {
        conv: convId,
        newMax: advance ? newMax : 0,
        newTs: advance ? newTs : 0,
        advance: advance ? 1 : 0,
        gapCursor,
        now,
        deep: deep ? 1 : 0,
        deepAt: deep ? now : 0,
        attempts,
        nextAt,
        outcome,
        error
    };
}

function classifyPersistedRcsAttachmentRow(
    row: typeof rcsAttachmentsTable.$inferSelect
): AdmittedPersistedRcsAttachmentRow | undefined {
    const messageId = sourceIdOrUndefined(row.messageId);
    const mediaId = sourceIdOrUndefined(row.mediaId);
    if (!messageId || !mediaId) return undefined;
    if (row.mimeType !== null && typeof row.mimeType !== "string") return undefined;
    if (row.fileName !== null && typeof row.fileName !== "string") return undefined;
    if (row.sizeBytes !== null && !isNonnegativeSafeInteger(row.sizeBytes)) return undefined;
    if (row.decryptionKey !== null && typeof row.decryptionKey !== "string") return undefined;
    return {
        messageId,
        mediaId,
        mimeType: row.mimeType,
        fileName: row.fileName,
        sizeBytes: row.sizeBytes,
        decryptionKey: row.decryptionKey
    };
}

function classifyRcsReactionEmoji(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    return value;
}

/** A stored attachment plus the message it belongs to (Prompt 6's media route needs the pair). */
export interface StoredRcsAttachment extends RcsSidecarAttachment {
    messageId: string;
}

/** One row of `rcs_sync_state` — a conversation's FORWARD currency (see the table doc). */
export type RcsSyncState = typeof rcsSyncStateTable.$inferSelect;

const RCS_SYNC_STATE_READ_PROJECTION = {
    ...getTableColumns(rcsSyncStateTable),
    nextAttemptAtStorageClass: sql<string>`typeof(${rcsSyncStateTable.nextAttemptAt})`.as(
        "next_attempt_at_storage_class"
    ),
    deepSweptAtStorageClass: sql<string>`typeof(${rcsSyncStateTable.deepSweptAt})`.as("deep_swept_at_storage_class"),
    attemptsStorageClass: sql<string>`typeof(${rcsSyncStateTable.attempts})`.as("attempts_storage_class"),
    hwMsgIdStorageClass: sql<string>`typeof(${rcsSyncStateTable.hwMsgId})`.as("hw_msg_id_storage_class"),
    hwTsMsStorageClass: sql<string>`typeof(${rcsSyncStateTable.hwTsMs})`.as("hw_ts_ms_storage_class"),
    convTsMsStorageClass: sql<string>`typeof(${rcsSyncStateTable.convTsMs})`.as("conv_ts_ms_storage_class"),
    sweptAtStorageClass: sql<string>`typeof(${rcsSyncStateTable.sweptAt})`.as("swept_at_storage_class")
};

type PersistedRcsSyncStateReadRow = RcsSyncState & {
    nextAttemptAtStorageClass: string;
    deepSweptAtStorageClass: string;
    attemptsStorageClass: string;
    hwMsgIdStorageClass: string;
    hwTsMsStorageClass: string;
    convTsMsStorageClass: string;
    sweptAtStorageClass: string;
};

function nonnegativeSafeIntegerOrZero(value: unknown): number {
    return isNonnegativeSafeInteger(value) ? value : 0;
}

type AdmittedRcsSweepOutcome = "" | "clean" | "capped" | "error" | "cooldown";

function projectPersistedRcsSweepOutcome(value: unknown): AdmittedRcsSweepOutcome {
    switch (value) {
        case "":
        case "clean":
        case "capped":
        case "error":
        case "cooldown":
            return value;
        default:
            return "";
    }
}

function projectRcsSyncState(row: PersistedRcsSyncStateReadRow): RcsSyncState | undefined {
    const {
        nextAttemptAtStorageClass,
        deepSweptAtStorageClass,
        attemptsStorageClass,
        hwMsgIdStorageClass,
        hwTsMsStorageClass,
        convTsMsStorageClass,
        sweptAtStorageClass,
        ...persistedRow
    } = row;
    const persistedConvId: unknown = persistedRow.convId;
    if (typeof persistedConvId !== "string" || persistedConvId.length === 0) return undefined;
    const persistedPhoneId: unknown = persistedRow.phoneId;
    const phoneId = isBoundedRcsPhoneId(persistedPhoneId) ? persistedPhoneId : INVALID_PERSISTED_RCS_PHONE_ID;
    const persistedConvLatestId: unknown = persistedRow.convLatestId;
    const convLatestId = typeof persistedConvLatestId === "string" ? persistedConvLatestId : "";
    const persistedGapCursor: unknown = persistedRow.gapCursor;
    const gapCursor =
        typeof persistedGapCursor === "string" && persistedGapCursor.length > 0 ? persistedGapCursor : null;
    const nextAttemptAt =
        nextAttemptAtStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.nextAttemptAt) : 0;
    const deepSweptAt =
        deepSweptAtStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.deepSweptAt) : 0;
    const sweptAt = sweptAtStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.sweptAt) : 0;
    const attempts = attemptsStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.attempts) : 0;
    const hwMsgId = hwMsgIdStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.hwMsgId) : 0;
    const hwTsMs = hwTsMsStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.hwTsMs) : 0;
    const convTsMs = convTsMsStorageClass === "integer" ? nonnegativeSafeIntegerOrZero(persistedRow.convTsMs) : 0;
    const outcome = projectPersistedRcsSweepOutcome(persistedRow.outcome);
    const persistedLastError: unknown = persistedRow.lastError;
    const lastError = typeof persistedLastError === "string" ? persistedLastError : null;
    return {
        ...persistedRow,
        convId: persistedConvId,
        phoneId,
        convLatestId,
        gapCursor,
        nextAttemptAt,
        deepSweptAt,
        sweptAt,
        attempts,
        hwMsgId,
        hwTsMs,
        convTsMs,
        outcome,
        lastError
    };
}

/** Per-conversation backfill cursor state. */
export interface RcsCursorState {
    cursor: string | null;
    backfilledComplete: boolean;
}

/**
 * The RCS message cache (better-sqlite3 via Drizzle), mirroring the {@link DrizzleWebhookStore}
 * store-class pattern: own handle on a dedicated `rcs.db`, `CREATE TABLE IF NOT EXISTS`, typed
 * Drizzle queries. Typecheck-verified here; the unit tests exercise it against temp-file databases
 * (better-sqlite3 is available in tests). All writes are synchronous, and related multi-row
 * snapshots use explicit transactions so a native SQLite failure cannot publish partial state.
 */
export class RcsCacheStore {
    readonly name = "rcs-database";
    #db: BetterSQLite3Database;
    /**
     * The raw handle, for transactions and for SQL written by hand rather than through Drizzle, for
     * example retention and the local erase.
     */
    #sqlite: Database.Database;
    #owner: OwnerOnlySqliteHandle;
    readonly #storage: PreparedSqlitePath;
    readonly #now: () => number;
    readonly #retentionMs: number;
    readonly #maxMessages: number;
    #closed = false;
    #conversationWritesPaused = false;
    /**
     * RCS sends since start whose short tmp id could not be kept, so they used the long envelope;
     * read by unrecordedSends (the hourly send-linking line) and the health detail.
     */
    #shortTmpIdFallbacks = 0;
    /** Our own messages since start whose frame carried the tmpID we minted (see upsertMessage). */
    #echoedTmpIds = 0;
    #lastEchoedTmpIdShape: RcsTmpIdShape | undefined;
    /** RCS sends since start whose record could not be opened or closed (see openOutboundSendRecord). */
    #sendRecordFailures = 0;
    /** Our own messages since start that linked to their send when first stored (see linkedCopies). */
    #linkedCopies = 0;
    /** Our own messages since start that could have linked but found no send (see unmatchedCopies). */
    #unmatchedCopies = 0;

    constructor(dbPath: string, options: RcsCacheStoreOptions = {}) {
        this.#now = options.now ?? Date.now;
        this.#retentionMs = positiveSafeInteger(options.retentionMs ?? DEFAULT_RETENTION_MS, "retentionMs");
        this.#maxMessages = positiveSafeInteger(options.maxMessages ?? DEFAULT_MAX_MESSAGES, "maxMessages");
        const opened = this.#openInitialized(dbPath);
        this.#storage = opened.storage;
        this.#owner = opened.owner;
        this.#sqlite = opened.sqlite;
        this.#db = opened.db;
    }

    #openInitialized(location: string | PreparedSqlitePath): OpenedRcsDatabase {
        const storage =
            typeof location === "string"
                ? prepareSqlitePath(location)
                : prepareSqliteChild(location.directory, location.fileName);
        const owner = openOwnerOnlySqlite(storage.path);
        const sqlite = owner.sqlite;
        try {
            enableWalMode(sqlite);
            // Deleted message text and attachment decryption keys are overwritten in SQLite pages;
            // retention also checkpoints/truncates the WAL after a successful deletion pass.
            sqlite.pragma("secure_delete = ON");
            sqlite
                .transaction(() => {
                    createOrUpgradeRcsSchema(sqlite, () => this.#retentionNow());
                })
                .immediate();
            // Startup writes materialize WAL/SHM. Live verification must remain metadata-only:
            // closing any independently opened family fd would release SQLite's process locks.
            owner.verify();
            return { storage, owner, sqlite, db: drizzle(sqlite) };
        } catch (error) {
            try {
                owner.close();
            } catch {
                // Preserve the initialization/security error that made this store unusable.
            }
            throw error;
        }
    }

    #adoptOpened(opened: OpenedRcsDatabase): void {
        // All three references change synchronously, so no store method can observe mixed owners.
        this.#owner = opened.owner;
        this.#sqlite = opened.sqlite;
        this.#db = opened.db;
        this.#closed = false;
    }

    // ---- conversations ----

    #upsertConversationRow(row: ConversationPersistenceRow): void {
        this.#db
            .insert(rcsConversationsTable)
            .values({ ...row, cachedAtMs: this.#retentionNow() })
            .onConflictDoUpdate({ target: rcsConversationsTable.id, set: row })
            .run();
    }

    /**
     * Fence synchronous conversation publication across destructive unpair cleanup. Listener and
     * reconciler work drains first; this final gate catches a late outbound new-chat continuation.
     */
    pauseConversationWrites(): void {
        this.start();
        this.#conversationWritesPaused = true;
    }

    /** Reopen conversation publication only after the replacement empty database is authoritative. */
    resumeConversationWrites(): void {
        this.start();
        this.#conversationWritesPaused = false;
    }

    #assertConversationWritesOpen(): void {
        if (this.#conversationWritesPaused) throw new Error(PAUSED_CONVERSATION_WRITE_MESSAGE);
    }

    /**
     * Save one conversation, replacing a saved row with the same id. The store checks only the id
     * again (see conversationRow). A conversation from the sidecar was checked where it entered bbd,
     * by classifyRcsSidecarConversation (event stream, reconciler lists and new-chat). bbd builds
     * the others from checked messages (the listener's stand-in conversation) or from saved rows it
     * has just checked (repairOrphanedConversations). Every read still checks each saved row.
     */
    upsertConversation(conv: RcsSidecarConversation): void {
        this.#assertConversationWritesOpen();
        this.#upsertConversationRow(conversationRow(conv));
    }

    /**
     * Save a whole conversation list in one transaction. Every id is checked before the first write,
     * and a failed SQLite write saves none of the list.
     */
    upsertConversations(convs: readonly RcsSidecarConversation[]): void {
        this.#assertConversationWritesOpen();
        const rows = convs.map(conv => conversationRow(conv));
        this.#sqlite.transaction(() => {
            for (const row of rows) this.#upsertConversationRow(row);
        })();
    }

    getConversation(id: string): RcsSidecarConversation | undefined {
        const conversationID = sourceIdOrUndefined(id);
        if (!conversationID) return undefined;
        const row = this.#db
            .select()
            .from(rcsConversationsTable)
            .where(and(eq(rcsConversationsTable.id, conversationID), ...ADMITTED_RCS_CONVERSATION_ROW_CHECKS))
            .get();
        return row ? rowToConversation(row) : undefined;
    }

    /**
     * Create conversation rows for any conv_id that has MESSAGES but no conversation — a
     * "message-first" thread that was only ever synthesized in memory and never persisted.
     *
     * Such a thread is invisible: `get-chats` serves from {@link listConversations}, so the app
     * never lists it no matter how many messages arrive. Verified in production on 2026-07-27,
     * where conversations `221`, `822` and `94` each had messages and no row — `822` being the
     * first-ever text from a new number, the exact "message I can see in Google Messages but not
     * in the app" complaint that started this whole audit.
     *
     * Runs once at listener start. Rebuilds each row from that thread's own newest message, which
     * is all the information we have; a later real conversation snapshot upserts over it.
     * Returns the ids repaired so the caller can log them (no silent repairs).
     */
    repairOrphanedConversations(): string[] {
        const candidates = this.#db
            .select({
                convId: rcsMessagesTable.convId,
                storedConversationId: rcsConversationsTable.id,
                participantsJson: rcsConversationsTable.participantsJson
            })
            .from(rcsMessagesTable)
            .leftJoin(
                rcsConversationsTable,
                and(eq(rcsConversationsTable.id, rcsMessagesTable.convId), ...ADMITTED_RCS_CONVERSATION_ROW_CHECKS)
            )
            .where(
                and(
                    ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
                    ADMITTED_RCS_MESSAGE_TYPE_SQL,
                    ADMITTED_RCS_MESSAGE_TEXT_SQL,
                    ADMITTED_RCS_MESSAGE_SENDER_SQL,
                    ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
                    ADMITTED_RCS_MESSAGE_DIRECTION_SQL
                )
            )
            .groupBy(rcsMessagesTable.convId)
            .all();

        const orphans: string[] = [];
        for (const candidate of candidates) {
            const convId = sourceIdOrUndefined(candidate.convId);
            if (!convId) continue;
            const storedConversationId = sourceIdOrUndefined(candidate.storedConversationId);
            if (
                storedConversationId === convId &&
                projectPersistedRcsConversationParticipants(candidate.participantsJson) !== undefined
            ) {
                continue;
            }
            orphans.push(convId);
        }

        const repaired: string[] = [];
        for (const convId of orphans) {
            const newest = this.#db
                .select()
                .from(rcsMessagesTable)
                .where(
                    and(
                        eq(rcsMessagesTable.convId, convId),
                        ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
                        ADMITTED_RCS_MESSAGE_TYPE_SQL,
                        ADMITTED_RCS_MESSAGE_TEXT_SQL,
                        ADMITTED_RCS_MESSAGE_SENDER_SQL,
                        ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
                        ADMITTED_RCS_MESSAGE_DIRECTION_SQL
                    )
                )
                .orderBy(desc(rcsMessagesTable.tsMs))
                .get();
            if (!newest || !isNonnegativeSafeInteger(newest.tsMs)) continue;
            const newestIdentity = classifyRcsMessageIdentity(newest.id, newest.convId);
            if (!newestIdentity || newestIdentity.conversationID !== convId) continue;
            const newestType = classifyRcsMessageType(newest.type);
            if (!newestType) continue;
            const newestText = persistedTextOrUndefined(newest.text);
            if (newestText === undefined) continue;
            // Prefer a counterparty as the participant: our own address is not a useful title.
            const sender = this.#db
                .select()
                .from(rcsMessagesTable)
                .where(
                    and(
                        eq(rcsMessagesTable.convId, newestIdentity.conversationID),
                        eq(rcsMessagesTable.senderIsMe, 0),
                        ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
                        ADMITTED_RCS_MESSAGE_TYPE_SQL,
                        ADMITTED_RCS_MESSAGE_SENDER_SQL,
                        ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
                        ADMITTED_RCS_MESSAGE_DIRECTION_SQL
                    )
                )
                .orderBy(desc(rcsMessagesTable.tsMs))
                .get();
            const participant = sender ? stringOrUndefined(sender.sender) : undefined;
            if (sender && participant === undefined) continue;
            this.upsertConversation({
                conversationID: newestIdentity.conversationID,
                type: newestType,
                name: "",
                participants: participant === undefined ? [] : [participant],
                isGroup: false,
                lastMessageSnippet: newestText,
                lastMessageTimestampMs: newest.tsMs,
                unread: false
            });
            repaired.push(newestIdentity.conversationID);
        }
        return repaired;
    }

    /** All conversations, most-recent first (Prompt 6's `get-chats`). */
    listConversations(): RcsSidecarConversation[] {
        const rows = this.#db
            .select()
            .from(rcsConversationsTable)
            .where(and(...ADMITTED_RCS_CONVERSATION_ROW_CHECKS))
            .orderBy(desc(rcsConversationsTable.lastTsMs))
            .all();
        const conversations: RcsSidecarConversation[] = [];
        for (const row of rows) {
            const conversation = rowToConversation(row);
            if (conversation) conversations.push(conversation);
        }
        return conversations;
    }

    // ---- messages ----

    /**
     * Idempotent upsert by messageID. Returns `isNew:true` on a first insert, `false` when the
     * row already existed (a status/text advance) — the listener uses this to fan the event out
     * as `new-message` vs `updated-message`. Also returns `changed:true` when an EXISTING row's
     * status, text or attempt actually advanced, or the frame brought a media id the store did not
     * have for it (the full picture Google sends after a preview), so the listener can push a status
     * update (delivered/read/edit/picture) but SKIP a re-delivery that changed nothing but the
     * reaction snapshot (reactions ride on message frames and are relayed separately — pushing them
     * would wake the device for nothing).
     * A message stored as ours stays ours: a later frame without IsMe never makes it incoming.
     */
    upsertMessage(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        const classified = classifyRcsSidecarMessageCore(msg);
        if (!classified) throw new Error(INVALID_MESSAGE_SNAPSHOT_MESSAGE);
        return this.#upsertClassifiedMessage(classified);
    }

    #upsertClassifiedMessage(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        const { result, lookup } = this.#sqlite.transaction(() => {
            const existing = this.#db
                .select({
                    id: rcsMessagesTable.id,
                    status: rcsMessagesTable.status,
                    text: rcsMessagesTable.text,
                    senderIsMe: rcsMessagesTable.senderIsMe,
                    senderIsMeStorageClass: sql<string>`typeof(${rcsMessagesTable.senderIsMe})`,
                    outboundCorrelation: rcsMessagesTable.outboundCorrelation,
                    outboundCorrelationPhoneId: rcsMessagesTable.outboundCorrelationPhoneId,
                    cachedAtMs: rcsMessagesTable.cachedAtMs
                })
                .from(rcsMessagesTable)
                .where(eq(rcsMessagesTable.id, msg.messageID))
                .get();
            // A message stored as ours stays ours. Google can leave IsMe unset on any later frame (only
            // an outgoing status says ours on its own: a named OUTGOING_ one, or a code from 1 to 99
            // that arrives as digits), and a from-me message misattributed as incoming changes which
            // side its bubble is on. Live frames, history backfill and sweeps all reach this guard.
            const senderIsMe =
                msg.senderIsMe ||
                (existing?.senderIsMeStorageClass === "integer" && booleanFromSqliteFlag(existing.senderIsMe) === true);
            let incomingWire = senderIsMe
                ? this.resolveOutboundTmpId(msg.tmpID, msg.conversationID, msg.providerEpoch)
                : undefined;
            // What looking for this message's send found, when it could have linked to one.
            let lookup: SendRecordLookup | undefined;
            if (senderIsMe && existing == null && !msg.tmpID) {
                // Google does not return our tmpID on the frames bbd sees, so the first frame of our
                // own message without one may be Google's copy of a recorded send. Any other tmpID was
                // made elsewhere, and a message already stored is never linked again.
                lookup = this.#claimSendRecord(msg);
                incomingWire = lookup?.correlation;
            } else if (senderIsMe && existing == null && incomingWire !== undefined && isRcsOwnTmpId(msg.tmpID)) {
                // Google returned our own tmpID: the send it names is taken as well, so a look-alike
                // without one never takes that send too. Counted, so the hourly send-linking line and
                // the first-echo line can show whether Google echoes the shape we mint.
                this.#markSendRecordTaken(msg.tmpID);
                this.#echoedTmpIds += 1;
                this.#lastEchoedTmpIdShape = rcsTmpIdShape(msg.tmpID);
                lookup = { correlation: incomingWire };
            }
            const incomingCorrelation =
                incomingWire !== undefined && parseRcsAttemptCorrelation(incomingWire) ? incomingWire : undefined;
            const incomingPhoneId =
                senderIsMe && isBoundedRcsPhoneId(msg.phoneID) && msg.phoneID.length > 0 ? msg.phoneID : undefined;
            const storedRawCorrelation = existing?.outboundCorrelation ?? undefined;
            // An older Gator, running during a rollback, saves an echoed short tmp id as if it were a
            // plain temp id. Look it up like an echo, so that send gets its exact attempt back.
            const storedCorrelation =
                storedRawCorrelation === undefined
                    ? undefined
                    : this.resolveOutboundTmpId(storedRawCorrelation, msg.conversationID, msg.providerEpoch);
            const storedPhoneId = existing?.outboundCorrelationPhoneId ?? undefined;
            const storedPairIsValid = Boolean(
                storedCorrelation &&
                parseRcsAttemptCorrelation(storedCorrelation) &&
                isBoundedRcsPhoneId(storedPhoneId) &&
                storedPhoneId.length > 0
            );
            let retainedCorrelation = storedPairIsValid ? storedCorrelation! : null;
            let retainedCorrelationPhoneId = storedPairIsValid ? storedPhoneId! : null;
            if (incomingPhoneId) {
                if (retainedCorrelationPhoneId !== incomingPhoneId) {
                    // A new phone owns a different message-id namespace. Replace only from this
                    // atomically stamped frame; a separate /status observation could race events.
                    retainedCorrelation = incomingCorrelation ?? null;
                    retainedCorrelationPhoneId = incomingCorrelation ? incomingPhoneId : null;
                } else if (
                    incomingCorrelation &&
                    (!retainedCorrelation || refinesStoredCorrelation(retainedCorrelation, incomingCorrelation))
                ) {
                    // The first correlation stays, except that a later frame naming the exact attempt of
                    // the same send replaces its bare temp id. A different send never replaces it.
                    retainedCorrelation = incomingCorrelation;
                    retainedCorrelationPhoneId = incomingPhoneId;
                }
            }
            // The app learns the attempt only from a message event, so newly learning it is a change.
            // A short id that was saved is not something the app could match, so it counts as unknown.
            const correlationLearned =
                existing != null &&
                !isExactCorrelation(storedPairIsValid ? storedRawCorrelation! : null) &&
                isExactCorrelation(retainedCorrelation);
            const row = {
                id: msg.messageID,
                convId: msg.conversationID,
                sender: msg.sender,
                senderIsMe: senderIsMe ? 1 : 0,
                text: msg.text ? msg.text : null,
                tsMs: msg.timestampMs ?? 0,
                type: msg.type,
                status: msg.status,
                statusRaw: msg.statusRaw ? msg.statusRaw : null,
                isMms: msg.type === "MMS" ? 1 : 0,
                outboundCorrelation: retainedCorrelation,
                outboundCorrelationPhoneId: retainedCorrelationPhoneId
            };
            this.#db
                .insert(rcsMessagesTable)
                .values({
                    ...row,
                    // A duplicate/status/sweep delivery must not extend how long message content
                    // and attachment decryption keys remain cached.
                    cachedAtMs: existing?.cachedAtMs || this.#retentionNow()
                })
                .onConflictDoUpdate({ target: rcsMessagesTable.id, set: row })
                .run();

            // MERGE this message's attachments per (messageId, mediaId) — do NOT wholesale
            // delete+reinsert. RCS media downloads/decrypts ASYNCHRONOUSLY in the sidecar, so an
            // early frame can carry a mediaID with no decryptionKey and a later status/text-only
            // frame can re-send it keyless (or omit it entirely). The old delete-then-reinsert
            // dropped the learned key, so the media route (`/rcs/attachment/:id/download`) then
            // 404'd and the picture never loaded ("some load, some don't"). COALESCE instead: an
            // incoming null/empty field never overwrites a stored non-null one, and we don't delete
            // attachments a later frame omits.
            // Media ids this frame brings that the store did not have; only such a picture can be a
            // re-upload that an older stored picture may join (see #recordAttachmentParts).
            const newMediaIds = new Set<string>();
            for (const att of msg.attachments ?? []) {
                if (!att.mediaID) continue;
                const priorRow = this.#db
                    .select()
                    .from(rcsAttachmentsTable)
                    .where(
                        and(
                            eq(rcsAttachmentsTable.messageId, msg.messageID),
                            eq(rcsAttachmentsTable.mediaId, att.mediaID),
                            ADMITTED_RCS_ATTACHMENT_SQL
                        )
                    )
                    .get();
                if (!priorRow) newMediaIds.add(att.mediaID);
                const prior = priorRow ? classifyPersistedRcsAttachmentRow(priorRow) : undefined;
                const merged = {
                    messageId: msg.messageID,
                    mediaId: att.mediaID,
                    mimeType: att.mimeType ? att.mimeType : (prior?.mimeType ?? null),
                    fileName: att.fileName ? att.fileName : (prior?.fileName ?? null),
                    sizeBytes: typeof att.sizeBytes === "number" ? att.sizeBytes : (prior?.sizeBytes ?? null),
                    decryptionKey: att.decryptionKey ? att.decryptionKey : (prior?.decryptionKey ?? null)
                };
                this.#db
                    .insert(rcsAttachmentsTable)
                    .values(merged)
                    .onConflictDoUpdate({
                        target: [rcsAttachmentsTable.messageId, rcsAttachmentsTable.mediaId],
                        set: merged
                    })
                    .run();
            }
            this.#recordAttachmentParts(msg.messageID, msg.attachments ?? [], newMediaIds);
            // A picture that arrives after its message (the full picture Google sends after a preview)
            // is a change too, so the app hears about it even when status and text stay the same.
            const changed =
                existing != null &&
                (existing.status !== row.status ||
                    existing.text !== row.text ||
                    correlationLearned ||
                    newMediaIds.size > 0);
            return { result: { isNew: existing == null, changed }, lookup };
        })();
        // Counted only once the write is kept, so a message whose write failed counts once, when it
        // comes again.
        if (lookup?.correlation !== undefined || lookup?.caption) this.#linkedCopies += 1;
        else if (lookup !== undefined) this.#unmatchedCopies += 1;
        return result;
    }

    /**
     * Remember which part of the message (Google's ActionMessageID) each new media id of this frame
     * belongs to, in the pairing the cache is bound to, with a per-message "first seen" number. A
     * part is listed under the media id it was first seen with and downloads its most recently first
     * seen media that has a key. When a message gets its first part, a single stored picture with no
     * recorded part (stored by an older build, or by this build when no valid part id arrived or the
     * part write failed) joins that part only if this frame has exactly one media, that media is new
     * to the store, it has a part id, and both have the same MIME type: a picture the message already
     * had is never taken for a re-upload of another one. If the lone picture was in fact a different
     * one, the two become one attachment under its name, which then downloads the new picture. Runs
     * inside the message
     * upsert's transaction in a savepoint of its own: when a part write fails, the parts stay as they
     * were and the frame is stored as before part ids existed; a failure that ended the whole
     * transaction is rethrown.
     */
    #recordAttachmentParts(
        messageId: string,
        attachments: readonly RcsSidecarAttachment[],
        newMediaIds: ReadonlySet<string>
    ): void {
        const media = attachments.filter(att => !!att.mediaID);
        const parts = media.filter((att): att is RcsSidecarAttachment & { partID: string } => !!att.partID);
        if (parts.length === 0) return;
        try {
            this.#sqlite.transaction(() => {
                const boundEpoch = this.#sqlite
                    .prepare("SELECT v FROM rcs_meta WHERE k = 'provider_epoch'")
                    .pluck()
                    .get();
                if (!isRcsProviderEpoch(boundEpoch)) return;
                const knownParts = this.#sqlite
                    .prepare("SELECT COUNT(*) FROM rcs_attachment_parts WHERE message_id = ? AND provider_epoch = ?")
                    .pluck()
                    .get(messageId, boundEpoch);
                let seen =
                    (this.#sqlite
                        .prepare(
                            `SELECT COALESCE(MAX(first_seen), 0) FROM rcs_attachment_parts
                             WHERE message_id = ? AND typeof(first_seen) = 'integer'`
                        )
                        .pluck()
                        .get(messageId) as number) + 1;
                // A media id already recorded keeps its part and number, so a replayed frame never
                // changes them; only a row left from another pairing is replaced.
                const record = this.#sqlite.prepare(
                    `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (message_id, media_id) DO UPDATE SET
                         part_id = excluded.part_id,
                         provider_epoch = excluded.provider_epoch,
                         first_seen = excluded.first_seen
                     WHERE provider_epoch IS NOT excluded.provider_epoch`
                );
                const only = media.length === 1 ? parts[0] : undefined;
                if (knownParts === 0 && only && newMediaIds.has(only.mediaID)) {
                    const older = this.#admittedAttachmentRows(messageId).filter(row => row.mediaId !== only.mediaID);
                    const candidate = older.length === 1 ? older[0] : undefined;
                    if (candidate?.mimeType && candidate.mimeType === only.mimeType) {
                        record.run(messageId, candidate.mediaId, only.partID, boundEpoch, seen);
                        seen += 1;
                    }
                }
                for (const att of parts) record.run(messageId, att.mediaID, att.partID, boundEpoch, seen);
            })();
        } catch (error) {
            // Only this savepoint rolled back: the frame is stored without parts. A failure that
            // ended the whole transaction must reach the caller.
            if (!this.#sqlite.inTransaction) throw error;
        }
    }

    /**
     * Look for the recorded send (see mintOutboundTmpId) that a frame is Google's copy of, and take
     * its record so no other frame can have it. Google does not return our tmpID, so the copy is
     * matched by what was sent. The caller passes only the first frame of our own message, without a
     * tmpID. The frame must also have a status a send has (gator-rcs reports a tombstone as
     * `received`), name the paired phone and the pairing the cache is bound to, list at most one
     * file and have a real timestamp. The record must be of that pairing and conversation, have the
     * same fingerprint of the tidied text, be open, and have been handed to gator-rcs at most 30
     * minutes ago by the server's clock and at most 5 minutes after the frame's own time, so an old
     * identical message read from history never takes a new send. A text's record fits only a frame
     * without a file; a file's fits a frame without one yet (a large picture's file comes later) or
     * with one of the same broad kind. Sizes never count. A frame without a file may be a text's
     * copy or a picture's, so when both a text's and a file's record fit it, it takes neither and
     * stays a message of its own: it shows twice, as before linking, but never in another send's
     * bubble. Of several of one kind, the one handed over first wins, because Google returns copies
     * in the order it got the sends.
     *
     * A captioned file has two records (see mintOutboundTmpId): the file's, under the fingerprint of
     * no words, and its caption's, under the caption's fingerprint with the file's kind. Google
     * returns such a send as two messages, the caption alone and the file without words. The file's
     * copy takes the file's record and links. The caption's copy takes the caption record and links
     * to nothing, so it shows as the message of its own Google made it. A caption record counts as a
     * file's record for the rule above, so a frame without a file that fits both a text's record and
     * a caption record takes neither. A frame with the caption and a file of that kind (one message
     * with both) takes the file's record and the caption record, and links; when the file's record
     * is already taken it takes neither.
     *
     * Returns what the lookup found: the attempt envelope of the send whose record the frame took, or
     * none, and whether it took a caption record. The message write counts each as linked or
     * unmatched (see linkedCopies and unmatchedCopies). Returns undefined instead, counted as neither,
     * when the frame fails one of its checks above or is older than any open record could fit.
     *
     * Runs inside the message write's transaction, in a savepoint of its own, so the claim is kept
     * only with the message. Fail-soft like resolveOutboundTmpId: when the claim fails the frame is
     * stored unlinked, as before, and counts as unmatched, since it may show twice; a failure that
     * ended the whole transaction is rethrown.
     */
    #claimSendRecord(msg: RcsSidecarMessage): SendRecordLookup | undefined {
        const attachments = msg.attachments ?? [];
        if (
            !LINKABLE_COPY_STATUSES.has(msg.status) ||
            !isBoundedRcsPhoneId(msg.phoneID) ||
            msg.phoneID.length === 0 ||
            !isRcsProviderEpoch(msg.providerEpoch) ||
            attachments.length > 1 ||
            !(msg.timestampMs > 0)
        ) {
            return undefined;
        }
        const phoneId = msg.phoneID;
        const providerEpoch = msg.providerEpoch;
        try {
            const handedFrom = this.#retentionNow() - SEND_RECORD_LINK_WINDOW_MS;
            const handedUntil = msg.timestampMs + SEND_RECORD_COPY_LEAD_MS;
            // A message from history, older than any open record could fit, needs no lookup.
            if (handedUntil < handedFrom) return undefined;
            return this.#sqlite.transaction((): SendRecordLookup | undefined => {
                const boundEpoch = this.#sqlite
                    .prepare("SELECT v FROM rcs_meta WHERE k = 'provider_epoch'")
                    .pluck()
                    .get();
                const boundPhone = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'phone_epoch'").pluck().get();
                if (boundEpoch !== providerEpoch || boundPhone !== phoneId) return undefined;
                // An open record comes before a caption record, so a frame with a file and the caption
                // takes a 2.0.38 file record keyed on the caption before a caption record.
                const records = this.#sqlite
                    .prepare(
                        `SELECT tmp_id AS tmpId, correlation, media_kind AS mediaKind, link_state AS linkState
                         FROM rcs_outbound_tmp_ids
                         WHERE provider_epoch = @epoch AND conv_id = @conv AND content_key = @key
                           AND link_state IN ('open', '${OPEN_CAPTION_STATE}') AND typeof(handed_at_ms) = 'integer'
                           AND handed_at_ms >= @handedFrom AND handed_at_ms <= @handedUntil
                           AND (@kind IS NULL OR media_kind = @kind)
                         ORDER BY link_state = '${OPEN_CAPTION_STATE}', handed_at_ms, rowid`
                    )
                    .all({
                        epoch: providerEpoch,
                        conv: msg.conversationID,
                        key: rcsContentKey(msg.text),
                        handedFrom,
                        handedUntil,
                        kind: attachments[0] ? rcsMediaKind(attachments[0].mimeType) : null
                    }) as Array<{ tmpId: unknown; correlation: unknown; mediaKind: unknown; linkState: unknown }>;
                // Only a frame without a file can fit both a text's record and a file's. It may be the
                // text's copy or a picture's whose file comes later, and nothing tells which, so it
                // takes neither: a wrong pick would put it in the other send's bubble. A caption
                // record counts as a file's here: a caption's copy and a text's look the same, and
                // Google may return either first.
                const fitsText = records.some(candidate => candidate.mediaKind === "");
                const fitsFile = records.some(candidate => candidate.mediaKind !== "");
                if (fitsText && fitsFile) return { correlation: undefined };
                const record = records[0];
                if (typeof record?.correlation !== "string" || typeof record.tmpId !== "string") {
                    return { correlation: undefined };
                }
                const take = this.#sqlite.prepare(
                    "UPDATE rcs_outbound_tmp_ids SET link_state = 'linked' WHERE tmp_id = ? AND link_state = ?"
                );
                // Google returns a captioned file as two messages: the caption alone, then the file
                // without words, which takes the file's own record. The caption stays a message of
                // its own, as Google shows it. A frame that carries the file as well (one message
                // with both, as an MMS can be) is the whole send: it takes the file's record first,
                // and takes nothing when another copy without words already took that record, so
                // no two messages link to one send.
                if (record.linkState === OPEN_CAPTION_STATE && attachments.length > 0) {
                    const fileTmpId = record.tmpId.slice(0, -CAPTION_RECORD_SUFFIX.length);
                    if (take.run(fileTmpId, "open").changes !== 1) return { correlation: undefined };
                }
                const claimed = take.run(record.tmpId, record.linkState).changes;
                if (claimed !== 1) return { correlation: undefined };
                if (record.linkState !== OPEN_CAPTION_STATE) return { correlation: record.correlation };
                if (attachments.length === 0) return { correlation: undefined, caption: true };
                return { correlation: record.correlation };
            })();
        } catch (error) {
            // Only this savepoint rolled back: the frame is stored unlinked and counts as unmatched.
            // A failure that ended the whole transaction must reach the caller.
            if (!this.#sqlite.inTransaction) throw error;
            return { correlation: undefined };
        }
    }

    /**
     * Mark taken the record of a send whose copy carried our own short tmpID, and its caption record
     * when it has one, so a look-alike without one never takes that send as well. Only an open (or
     * pending) record changes. Runs inside the message write's transaction and is fail-soft like
     * #claimSendRecord: SQLite undoes only this one statement, and the copy still links through its
     * tmpID; a failure that ended the whole transaction is rethrown.
     */
    #markSendRecordTaken(tmpId: string): void {
        try {
            this.#sqlite
                .prepare(
                    `UPDATE rcs_outbound_tmp_ids SET link_state = 'linked'
                     WHERE tmp_id IN (?, ?) AND link_state IN ('pending', 'open', '${OPEN_CAPTION_STATE}')`
                )
                .run(tmpId, `${tmpId}${CAPTION_RECORD_SUFFIX}`);
        } catch (error) {
            if (!this.#sqlite.inTransaction) throw error;
        }
    }

    /**
     * Mint a short Google-shaped tmpID for one outbound send and keep the attempt envelope it stands
     * for, bound to this pairing and conversation. Returns undefined (send the envelope itself)
     * when the cache is not bound to `providerEpoch`, the input is not an attempt envelope (one that
     * names an attempt id), or the write fails.
     *
     * The row is also the send's record for linking Google's copy of the message, which never
     * carries our tmpID (see #claimSendRecord): a fingerprint of `content`'s text and, for a file,
     * its broad kind. A text is minted immediately before it is handed to gator-rcs, so its record
     * opens at once. A file is minted before its bytes are read, so its record stays pending until
     * openOutboundSendRecord. A file's record has the fingerprint of no words, because Google
     * returns its caption as a message of its own; a file with a caption gets a second row, its
     * caption record (the tmpID plus ":caption", which is never sent), with the caption's
     * fingerprint and the file's kind. Without `content` the row is written as Gator 2.0.36 wrote
     * it: no state, never linked by content.
     */
    mintOutboundTmpId(
        input: { providerEpoch: string; conversationId: string; correlation: string; content?: RcsSendContent },
        mint: () => string = mintRcsOwnTmpId
    ): string | undefined {
        if (
            !isRcsProviderEpoch(input.providerEpoch) ||
            !sourceIdOrUndefined(input.conversationId) ||
            parseRcsAttemptCorrelation(input.correlation)?.attemptGuid === undefined
        ) {
            return undefined;
        }
        try {
            return this.#sqlite.transaction((): string | undefined => {
                const boundEpoch = this.#sqlite
                    .prepare("SELECT v FROM rcs_meta WHERE k = 'provider_epoch'")
                    .pluck()
                    .get();
                if (boundEpoch !== input.providerEpoch) return undefined;
                const insert = this.#sqlite.prepare(
                    `INSERT OR IGNORE INTO rcs_outbound_tmp_ids
                         (tmp_id, provider_epoch, conv_id, correlation, created_at_ms,
                          content_key, media_kind, link_state, handed_at_ms)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
                );
                const createdAt = this.#retentionNow();
                const record = sendRecordColumns(input.content, createdAt);
                for (let attempt = 0; attempt < OUTBOUND_TMP_ID_MINT_TRIES; attempt++) {
                    const tmpId = mint();
                    if (!isRcsOwnTmpId(tmpId)) {
                        this.#shortTmpIdFallbacks += 1;
                        return undefined;
                    }
                    const added = insert.run(
                        tmpId,
                        input.providerEpoch,
                        input.conversationId,
                        input.correlation,
                        createdAt,
                        record.contentKey,
                        record.mediaKind,
                        record.linkState,
                        record.handedAtMs
                    ).changes;
                    if (added !== 1) continue;
                    const caption = captionRecordColumns(input.content);
                    if (caption) {
                        insert.run(
                            `${tmpId}${CAPTION_RECORD_SUFFIX}`,
                            input.providerEpoch,
                            input.conversationId,
                            input.correlation,
                            createdAt,
                            caption.contentKey,
                            caption.mediaKind,
                            "pending",
                            null
                        );
                    }
                    return tmpId;
                }
                this.#shortTmpIdFallbacks += 1;
                return undefined;
            })();
        } catch {
            this.#shortTmpIdFallbacks += 1;
            return undefined;
        }
    }

    /**
     * Open a file send's record, and its caption record when it has one, when the file is handed to
     * gator-rcs, so Google's copies may link to it from then on. Only a pending record opens, once.
     * Fail-soft: a failure is counted (see unrecordedSends) and never fails the send.
     */
    openOutboundSendRecord(tmpId: string): void {
        if (!isRcsOwnTmpId(tmpId)) return;
        try {
            this.#sqlite
                .prepare(
                    `UPDATE rcs_outbound_tmp_ids
                     SET link_state = CASE WHEN tmp_id = @tmpId THEN 'open' ELSE '${OPEN_CAPTION_STATE}' END,
                         handed_at_ms = @now
                     WHERE tmp_id IN (@tmpId, @captionId) AND link_state = 'pending'`
                )
                .run({ tmpId, captionId: `${tmpId}${CAPTION_RECORD_SUFFIX}`, now: this.#retentionNow() });
        } catch {
            this.#sendRecordFailures += 1;
        }
    }

    /**
     * Close the record of a send whose call to gator-rcs failed in any way, an unknown result such
     * as a 504 included, so no later copy links to a send the app shows as failed, and its caption
     * record with it. When a copy already took either one, Google got the send: nothing is closed,
     * so the file's own copy can still link after its caption's, and this returns true. Fail-soft,
     * like openOutboundSendRecord: a failure returns false.
     */
    closeOutboundSendRecord(tmpId: string): boolean {
        if (!isRcsOwnTmpId(tmpId)) return false;
        try {
            const records = [tmpId, `${tmpId}${CAPTION_RECORD_SUFFIX}`];
            const states = this.#sqlite
                .prepare("SELECT link_state FROM rcs_outbound_tmp_ids WHERE tmp_id IN (?, ?)")
                .pluck()
                .all(...records);
            if (states.includes("linked")) return true;
            this.#sqlite
                .prepare(
                    `UPDATE rcs_outbound_tmp_ids SET link_state = 'closed'
                     WHERE tmp_id IN (?, ?) AND link_state IN ('pending', 'open', '${OPEN_CAPTION_STATE}')`
                )
                .run(...records);
            return false;
        } catch {
            this.#sendRecordFailures += 1;
            return false;
        }
    }

    /**
     * RCS sends since start that could not be recorded for linking Google's copy: those whose short
     * tmp id could not be kept, and those whose record could not be opened or closed.
     */
    get unrecordedSends(): number {
        return this.#shortTmpIdFallbacks + this.#sendRecordFailures;
    }

    /**
     * Our own messages since start that linked to their send when first stored: Google's copy of a
     * send, linked by content, and a frame that carried our own short tmpID. A captioned file's
     * caption copy that took its caption record counts here too, though it stays a message of its own.
     */
    get linkedCopies(): number {
        return this.#linkedCopies;
    }

    /** Our own messages since start whose frame carried the tmpID Gator minted for the send. */
    get echoedTmpIds(): number {
        return this.#echoedTmpIds;
    }

    /** The shape of the last echoed tmpID, for the first-echo log line. */
    get lastEchoedTmpIdShape(): RcsTmpIdShape | undefined {
        return this.#lastEchoedTmpIdShape;
    }

    /**
     * Our own messages since start that passed every check for linking when first stored (see
     * #claimSendRecord) but found no send: none fit, both a text's record and a file's did, or the
     * lookup failed. A message typed in Google Messages on the paired phone counts here too.
     */
    get unmatchedCopies(): number {
        return this.#unmatchedCopies;
    }

    /**
     * The attempt envelope a short tmpID stands for, only inside the pairing the cache is bound to
     * (and the frame's own pairing, when it names one) and the conversation it was sent in. Any other
     * tmpID passes through unchanged. Read-only and fail-soft: a short id that is unknown, or that
     * cannot be looked up, gives undefined, and the frame is still stored. Only a failure that ended
     * the caller's transaction is rethrown, since the caller's later writes would run outside it.
     */
    resolveOutboundTmpId(
        tmpId: string | undefined,
        conversationId: string,
        frameProviderEpoch?: string
    ): string | undefined {
        if (!isRcsOwnTmpId(tmpId)) return tmpId;
        const inTransaction = this.#sqlite.inTransaction;
        try {
            const correlation = this.#sqlite
                .prepare(
                    `SELECT correlation FROM rcs_outbound_tmp_ids
                     WHERE tmp_id = ? AND conv_id = ?
                       AND provider_epoch = (SELECT v FROM rcs_meta WHERE k = 'provider_epoch')
                       AND (? IS NULL OR provider_epoch = ?)`
                )
                .pluck()
                .get(tmpId, conversationId, frameProviderEpoch ?? null, frameProviderEpoch ?? null);
            return typeof correlation === "string" ? correlation : undefined;
        } catch (error) {
            if (inTransaction && !this.#sqlite.inTransaction) throw error;
            return undefined;
        }
    }

    getMessage(id: string): CachedRcsSidecarMessage | undefined {
        const admittedMessageId = sourceIdOrUndefined(id);
        if (!admittedMessageId) return undefined;
        const row = this.#db
            .select()
            .from(rcsMessagesTable)
            .where(and(eq(rcsMessagesTable.id, admittedMessageId), ...ADMITTED_RCS_MESSAGE_ROW_CHECKS))
            .get();
        if (!row) return undefined;
        return rowToMessage(row, () => this.getAttachments(row.id));
    }

    /** Exact outbound correlation retained only inside the matching paired-phone namespace. */
    getOutboundAttempt(id: string, phoneId: string | undefined): RcsAttemptCorrelation | undefined {
        const admittedMessageId = sourceIdOrUndefined(id);
        if (!admittedMessageId || !isBoundedRcsPhoneId(phoneId) || phoneId.length === 0) {
            return undefined;
        }
        const row = this.#db
            .select({
                outboundCorrelation: rcsMessagesTable.outboundCorrelation,
                outboundCorrelationPhoneId: rcsMessagesTable.outboundCorrelationPhoneId
            })
            .from(rcsMessagesTable)
            .where(eq(rcsMessagesTable.id, admittedMessageId))
            .get();
        if (row?.outboundCorrelationPhoneId !== phoneId) return undefined;
        return parseRcsAttemptCorrelation(row?.outboundCorrelation);
    }

    /**
     * Messages for a conversation, oldest→newest. When `limit` is given, the MOST RECENT
     * `limit` are returned (still oldest→newest within that window) — the shape Prompt 6
     * pages for `get-chat-messages`.
     *
     * Rows whose `statusRaw` is in `hiddenStatuses` (see rcsHiddenNotices) are left out before the
     * limit, so a page still holds `limit` messages the app can show. A row without a raw status is
     * kept.
     */
    listMessages(convId: string, limit?: number, hiddenStatuses: readonly string[] = []): CachedRcsSidecarMessage[] {
        const admittedConvId = sourceIdOrUndefined(convId);
        if (!admittedConvId) return [];
        const admittedLimit = limit == null ? undefined : nonnegativeSafeInteger(limit, "limit");
        const q = this.#db
            .select()
            .from(rcsMessagesTable)
            .where(
                and(
                    eq(rcsMessagesTable.convId, admittedConvId),
                    ...ADMITTED_RCS_MESSAGE_ROW_CHECKS,
                    hiddenStatuses.length > 0
                        ? or(isNull(rcsMessagesTable.statusRaw), notInArray(rcsMessagesTable.statusRaw, [...hiddenStatuses]))
                        : undefined
                )
            )
            .orderBy(desc(rcsMessagesTable.tsMs));
        const rows = (admittedLimit === undefined ? q.all() : q.limit(admittedLimit).all()).reverse();
        const messages: CachedRcsSidecarMessage[] = [];
        for (const row of rows) {
            const message = rowToMessage(row, () => this.getAttachments(row.id));
            if (message) messages.push(message);
        }
        return messages;
    }

    countMessages(convId?: string): number {
        const admittedConvId = convId === undefined ? undefined : sourceIdOrUndefined(convId);
        if (convId !== undefined && !admittedConvId) return 0;
        const admittedMessageRow = and(...ADMITTED_RCS_MESSAGE_ROW_CHECKS);
        if (admittedConvId === undefined) {
            return this.#db.select({ id: rcsMessagesTable.id }).from(rcsMessagesTable).where(admittedMessageRow).all()
                .length;
        }
        const rows = this.#db
            .select({ id: rcsMessagesTable.id })
            .from(rcsMessagesTable)
            .where(and(eq(rcsMessagesTable.convId, admittedConvId), admittedMessageRow))
            .all();
        return rows.length;
    }

    /**
     * Retention for the tables an older Gator does not have (attachment parts, short tmp ids), each
     * in its own savepoint: a table that cannot be used (missing, or without these columns) undoes only
     * its own statements, so messages, keys, reactions and conversations are still pruned. A failure
     * that ends the whole transaction is rethrown.
     */
    #pruneTablesOlderBuildsLack(now: number, cutoff: number): { removed: number; skipped: number } {
        const steps: Array<() => number> = [
            // Parts of messages that are gone (pruned above, or by an older build) or of another pairing.
            () =>
                this.#sqlite
                    .prepare(
                        "DELETE FROM rcs_attachment_parts WHERE NOT EXISTS (SELECT 1 FROM rcs_messages WHERE id = rcs_attachment_parts.message_id)"
                    )
                    .run().changes +
                this.#sqlite
                    .prepare(
                        "DELETE FROM rcs_attachment_parts WHERE provider_epoch IS NOT (SELECT v FROM rcs_meta WHERE k = 'provider_epoch')"
                    )
                    .run().changes,
            // Short tmp ids follow the message rules: a future time is pulled back to now, then ids
            // older than the window, or beyond the newest maxMessages, go. A caption record sorts just
            // below its file's record, so at the cap the file's record, which an echoed tmpID needs,
            // is kept over its caption record.
            () => {
                this.#sqlite
                    .prepare(
                        `UPDATE rcs_outbound_tmp_ids
                         SET created_at_ms = ?
                         WHERE typeof(created_at_ms) = 'integer'
                           AND created_at_ms > ?`
                    )
                    .run(now, now);
                return (
                    this.#sqlite
                        .prepare(
                            `DELETE FROM rcs_outbound_tmp_ids
                             WHERE typeof(created_at_ms) <> 'integer' OR created_at_ms < ?`
                        )
                        .run(cutoff).changes +
                    this.#sqlite
                        .prepare(
                            `DELETE FROM rcs_outbound_tmp_ids WHERE tmp_id IN (
                                 SELECT tmp_id FROM rcs_outbound_tmp_ids
                                 ORDER BY created_at_ms DESC,
                                     CASE WHEN tmp_id LIKE '%${CAPTION_RECORD_SUFFIX}'
                                         THEN substr(tmp_id, 1, length(tmp_id) - ${CAPTION_RECORD_SUFFIX.length})
                                         ELSE tmp_id END DESC,
                                     tmp_id LIKE '%${CAPTION_RECORD_SUFFIX}'
                                 LIMIT -1 OFFSET ?
                             )`
                        )
                        .run(this.#maxMessages).changes
                );
            }
        ];
        let removed = 0;
        let skipped = 0;
        for (const step of steps) {
            try {
                removed += this.#sqlite.transaction(step)();
            } catch (error) {
                if (!this.#sqlite.inTransaction) throw error;
                skipped += 1;
            }
        }
        return { removed, skipped };
    }

    /**
     * Apply the metadata age/count policy in one transaction. Age is measured from the first
     * server receipt (`cached_at_ms`), never the phone-controlled message timestamp. The exact age
     * boundary is strict: rows OLDER than the cutoff are removed; a row exactly at the cutoff
     * survives. Malformed receipt/message timestamp storage joins that same pre-quota cleanup
     * rather than gaining ordering authority.
     *
     * After the age rule, the newest `maxMessages` messages survive by numeric Google message id,
     * which rises as messages arrive. History walks store old messages after recent ones, so
     * ordering by first-cache time evicted the newest messages. `ts_ms` is not used, because recent
     * rows can carry 1970 or 0 timestamps. Non-numeric ids fall back to first-cache time.
     *
     * Attachments (including decryption keys), reactions, and any ingest-journal rows an older build
     * wrote are deleted with their message. The removed ids (no content) are remembered in
     * `rcs_expired_messages`, so a sweep that reads them from the phone again does not store them
     * again. Forward/backfill cursor tables deliberately survive: deleting them would make the
     * reconciler re-download intentionally expired history.
     */
    runRetention(): RcsCacheRetentionResult {
        const empty = (failed: boolean): RcsCacheRetentionResult => ({
            ageRemoved: 0,
            countRemoved: 0,
            messagesRemoved: 0,
            dependentRowsRemoved: 0,
            conversationsRemoved: 0,
            remainingMessages: this.#safeMessageCount(),
            failed,
            optionalTablesSkipped: 0
        });
        try {
            const now = this.#retentionNow();
            const cutoff = now - this.#retentionMs;
            const result = this.#sqlite
                .transaction((): RcsCacheRetentionResult => {
                    // A host-clock rollback must not let a future receipt timestamp retain private
                    // content indefinitely. Preserve one fresh window for genuine integer receipts;
                    // malformed SQLite storage classes enter the ordinary age-prune path below.
                    this.#sqlite
                        .prepare(
                            `UPDATE rcs_messages
                         SET cached_at_ms = ?
                         WHERE typeof(cached_at_ms) = 'integer'
                           AND cached_at_ms > ?`
                        )
                        .run(now, now);
                    this.#sqlite
                        .prepare(
                            `UPDATE rcs_conversations
                         SET cached_at_ms = ?
                         WHERE typeof(cached_at_ms) = 'integer'
                           AND cached_at_ms > ?`
                        )
                        .run(now, now);
                    this.#sqlite.exec(
                        `CREATE TEMP TABLE IF NOT EXISTS rcs_retention_pruned (
                         msg_id TEXT PRIMARY KEY,
                         reason TEXT NOT NULL
                     );
                     DELETE FROM rcs_retention_pruned;`
                    );
                    // SQLite permits NULL in a non-INTEGER PRIMARY KEY. Remove malformed identities
                    // before populating the TEXT scratch table: one NULL scratch value would make the
                    // later `id NOT IN (...)` predicate unknown for every row and disable the cap.
                    let ageRemoved = this.#sqlite
                        .prepare(
                            `DELETE FROM rcs_messages
                         WHERE typeof(id) <> 'text'
                            OR id = ''`
                        )
                        .run().changes;
                    ageRemoved += this.#sqlite
                        .prepare(
                            `INSERT OR IGNORE INTO rcs_retention_pruned (msg_id, reason)
                         SELECT id, 'age' FROM rcs_messages
                         WHERE typeof(cached_at_ms) <> 'integer'
                            OR cached_at_ms < 0
                            OR cached_at_ms < ?
                            OR typeof(ts_ms) <> 'integer'
                            OR ts_ms < 0
                            OR ts_ms > ?`
                        )
                        .run(cutoff, Number.MAX_SAFE_INTEGER).changes;
                    const countRemoved = this.#sqlite
                        .prepare(
                            `INSERT OR IGNORE INTO rcs_retention_pruned (msg_id, reason)
                         SELECT id, 'count' FROM rcs_messages
                         WHERE NOT EXISTS (
                             SELECT 1 FROM rcs_retention_pruned
                             WHERE msg_id = rcs_messages.id
                         )
                         ORDER BY CAST(id AS INTEGER) DESC, cached_at_ms DESC, ts_ms DESC, id DESC
                         LIMIT -1 OFFSET ?`
                        )
                        .run(this.#maxMessages).changes;
                    const messagesRemoved = ageRemoved + countRemoved;

                    // Remember the removed ids (no content), so a sweep that reads them from the
                    // phone again does not store them again. The list has no cap: any id dropped
                    // from it could come back and be announced as new. Unpair or a new phone
                    // empties it.
                    this.#sqlite
                        .prepare(
                            "INSERT OR IGNORE INTO rcs_expired_messages (msg_id) SELECT msg_id FROM rcs_retention_pruned"
                        )
                        .run();

                    let dependentRowsRemoved = 0;
                    // rcs_ingest_log is no longer written; this deletes rows an older build wrote,
                    // together with their message.
                    for (const sql of [
                        "DELETE FROM rcs_attachments WHERE message_id IN (SELECT msg_id FROM rcs_retention_pruned)",
                        "DELETE FROM rcs_reactions WHERE message_id IN (SELECT msg_id FROM rcs_retention_pruned)",
                        "DELETE FROM rcs_ingest_log WHERE msg_id IN (SELECT msg_id FROM rcs_retention_pruned)"
                    ]) {
                        dependentRowsRemoved += this.#sqlite.prepare(sql).run().changes;
                    }
                    this.#sqlite
                        .prepare("DELETE FROM rcs_messages WHERE id IN (SELECT msg_id FROM rcs_retention_pruned)")
                        .run();

                    // Clean historical orphans left by older builds, even when this pass selected no message.
                    for (const sql of [
                        "DELETE FROM rcs_attachments WHERE NOT EXISTS (SELECT 1 FROM rcs_messages WHERE id = rcs_attachments.message_id)",
                        "DELETE FROM rcs_reactions WHERE NOT EXISTS (SELECT 1 FROM rcs_messages WHERE id = rcs_reactions.message_id)"
                    ]) {
                        dependentRowsRemoved += this.#sqlite.prepare(sql).run().changes;
                    }
                    const optionalTables = this.#pruneTablesOlderBuildsLack(now, cutoff);
                    dependentRowsRemoved += optionalTables.removed;

                    const conversationsRemoved = this.#sqlite
                        .prepare(
                            `DELETE FROM rcs_conversations
                         WHERE (
                             typeof(cached_at_ms) <> 'integer'
                             OR cached_at_ms < 0
                             OR cached_at_ms < ?
                           )
                           AND NOT EXISTS (
                               SELECT 1 FROM rcs_messages
                               WHERE typeof(rcs_conversations.id) = 'text'
                                 AND rcs_conversations.id <> ''
                                 AND conv_id = rcs_conversations.id
                           )`
                        )
                        .run(cutoff).changes;
                    const remainingMessages = this.#safeMessageCount();
                    return {
                        ageRemoved,
                        countRemoved,
                        messagesRemoved,
                        dependentRowsRemoved,
                        conversationsRemoved,
                        remainingMessages,
                        failed: false,
                        optionalTablesSkipped: optionalTables.skipped
                    };
                })
                .immediate();

            if (result.messagesRemoved > 0 || result.dependentRowsRemoved > 0 || result.conversationsRemoved > 0) {
                try {
                    this.#sqlite.pragma("wal_checkpoint(TRUNCATE)");
                } catch {
                    // Deletion already committed with secure_delete=ON. A busy WAL retries its
                    // normal checkpoint later; retention must not throw into daemon lifecycle.
                }
            }
            return result;
        } catch {
            return empty(true);
        }
    }

    /** Explicit local erase after the sidecar has successfully unpaired. */
    clearForUnpair(): RcsCacheClearResult {
        return this.#clearSessionData();
    }

    /**
     * Persist a fail-closed cleanup latch before asking the sidecar to delete its phone session.
     * A lost response, process exit, or later local erase failure must never let a same-phone
     * re-pair treat pre-unpair identifiers and decrypted-media references as current.
     */
    requirePhoneEpochCleanup(): void {
        this.start();
        this.#sqlite
            .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('phone_epoch_cleanup_required', '1')")
            .run();
        this.#checkpointWalTruncate();
    }

    /**
     * Erase all pairing-scoped data and atomically bind the replacement DB to the exact pairing.
     * Message, conversation, attachment, reaction, and cursor identifiers are only unique inside one
     * pairing, so retaining any of them would let a reused id inherit the old pairing's content.
     */
    clearForProviderEpoch(phoneId: string, providerEpoch: string): RcsCacheClearResult {
        return this.#clearSessionData({
            phoneId: this.#admitPhoneEpoch(phoneId),
            providerEpoch: this.#admitProviderEpoch(providerEpoch)
        });
    }

    /**
     * Compare both physical-phone and pairing-generation ownership without changing either. A
     * missing or malformed marker grants no ownership: a pre-upgrade DB that has only `phone_epoch`
     * is deliberately untrusted and receives one conservative media-first reset. Even an empty
     * cache without markers needs that reset, because decrypted media files live outside SQLite.
     */
    providerEpochDisposition(phoneId: string, providerEpoch: string): RcsPhoneEpochDisposition {
        const admittedPhoneId = this.#admitPhoneEpoch(phoneId);
        const admittedProviderEpoch = this.#admitProviderEpoch(providerEpoch);
        const cleanupRequired = this.#sqlite
            .prepare("SELECT 1 FROM rcs_meta WHERE k = 'phone_epoch_cleanup_required' LIMIT 1")
            .get();
        if (cleanupRequired !== undefined) return "reset-required";
        const phoneRow = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'phone_epoch'").get() as
            { v: unknown } | undefined;
        const providerRow = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'provider_epoch'").get() as
            { v: unknown } | undefined;
        if (isBoundedRcsPhoneId(phoneRow?.v) && phoneRow.v.length > 0 && isRcsProviderEpoch(providerRow?.v)) {
            return phoneRow.v === admittedPhoneId && providerRow.v === admittedProviderEpoch
                ? "current"
                : "reset-required";
        }
        return "reset-required";
    }

    /**
     * Shared logical erase and physical scrub for unpair and observed phone changes. It is
     * all-or-nothing, except that a short tmp id or attachment parts table that cannot be emptied
     * (only a damaged or tampered file causes that) is skipped and counted in
     * `optionalTablesSkipped`; everything else is still cleared. The replacement database is a new
     * file, so it gets fresh generation and seq rows from seedForwardState, and it optionally carries
     * the new phone and provider-epoch markers in the same atomic pathname swap.
     */
    #clearSessionData(identity?: { phoneId: string; providerEpoch: string }): RcsCacheClearResult {
        this.start();
        const result = this.#sqlite.transaction((): RcsCacheClearResult => {
            // The idle-retention scratch table is connection-local, but drop it as part of this
            // explicit boundary so it cannot carry old message identifiers into the next pairing.
            this.#sqlite.exec("DROP TABLE IF EXISTS temp.rcs_retention_pruned");

            const attachmentsRemoved = this.#sqlite.prepare("DELETE FROM rcs_attachments").run().changes;
            const reactionsRemoved = this.#sqlite.prepare("DELETE FROM rcs_reactions").run().changes;
            const journalRowsRemoved = this.#sqlite.prepare("DELETE FROM rcs_ingest_log").run().changes;
            const messagesRemoved = this.#sqlite.prepare("DELETE FROM rcs_messages").run().changes;
            const conversationsRemoved = this.#sqlite.prepare("DELETE FROM rcs_conversations").run().changes;
            const cursorsRemoved = this.#sqlite.prepare("DELETE FROM rcs_cursor").run().changes;
            const syncStatesRemoved = this.#sqlite.prepare("DELETE FROM rcs_sync_state").run().changes;
            // Unpair, a new phone and a new pairing all clear the expired ids, because message ids
            // only mean something within one pairing. The file swap below would drop them too, but
            // if that swap fails, this emptied file stays in use.
            this.#sqlite.prepare("DELETE FROM rcs_expired_messages").run();
            // Short tmp ids and attachment parts belong to the old pairing too. This build creates
            // both tables at startup and in every replacement file, so a delete fails only on a
            // damaged or tampered file. Each runs in a savepoint of its own, so such a table is
            // skipped and counted instead of stopping the unpair, and the file swap below replaces
            // both. A failure that ends the whole transaction is rethrown.
            let optionalTablesSkipped = 0;
            for (const table of ["rcs_outbound_tmp_ids", "rcs_attachment_parts"] as const) {
                try {
                    this.#sqlite.transaction(() => this.#sqlite.prepare(`DELETE FROM ${table}`).run())();
                } catch (error) {
                    if (!this.#sqlite.inTransaction) throw error;
                    optionalTablesSkipped += 1;
                }
            }

            return {
                conversationsRemoved,
                messagesRemoved,
                attachmentsRemoved,
                reactionsRemoved,
                journalRowsRemoved,
                cursorsRemoved,
                syncStatesRemoved,
                optionalTablesSkipped
            };
        })();

        // VACUUM cannot run inside the transaction. Checkpoint before it so the rebuild starts
        // from the committed empty tables, then checkpoint again because VACUUM itself can write
        // through WAL mode. A busy checkpoint is a cleanup failure, not a success to paper over.
        this.#checkpointWalTruncate();
        this.#sqlite.exec("VACUUM");
        this.#checkpointWalTruncate();
        this.#rotateDatabaseFiles(identity);
        return result;
    }

    /**
     * Prepare the replacement completely before closing the live handle. The rename is the only
     * point at which the canonical main file changes; if anything after close fails, reopen
     * whichever valid file still owns the canonical path before surfacing the cleanup error. The
     * unpair lifecycle must drain every other SQLite user first: WAL companions cannot safely be
     * rotated while another process or connection owns the old database.
     */
    #rotateDatabaseFiles(identity?: { phoneId: string; providerEpoch: string }): void {
        const temporaryName = `.${this.#storage.fileName}-reset-${randomUUID()}`;
        const temporaryStorage: PreparedSqlitePath = {
            directory: this.#storage.directory,
            fileName: temporaryName,
            path: path.join(this.#storage.directory.path, temporaryName)
        };
        let temporary: OpenedRcsDatabase | undefined;
        let liveHandleClosed = false;

        try {
            temporary = this.#openInitialized(temporaryStorage);
            if (identity !== undefined) {
                temporary.sqlite
                    .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('phone_epoch', ?)")
                    .run(identity.phoneId);
                temporary.sqlite
                    .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('provider_epoch', ?)")
                    .run(identity.providerEpoch);
            }
            this.#checkpointWalTruncate(temporary.sqlite);
            temporary.owner.close();
            this.#removeSqliteCompanions(temporary.storage);

            try {
                this.#owner.close();
            } finally {
                // better-sqlite3 normally closes without throwing, but recovery must still run if
                // a future close implementation throws after it has already closed the handle.
                liveHandleClosed = !this.#sqlite.open;
            }
            this.#removeSqliteCompanions(this.#storage);
            renameOwnerOnlyFile(this.#storage.directory, temporaryName, this.#storage.fileName);
            fsyncOwnerOnlyDirectory(this.#storage.directory);

            const replacement = this.#openInitialized(this.#storage);
            this.#adoptOpened(replacement);
        } catch (error) {
            if (temporary?.sqlite.open) {
                try {
                    temporary.owner.close();
                } catch {
                    // Continue exact-path cleanup and preserve the primary rotation error.
                }
            }
            if (!temporary?.sqlite.open) {
                this.#cleanupTemporaryDatabase(temporaryName);
            }

            if (liveHandleClosed) {
                try {
                    const recovered = this.#openInitialized(this.#storage);
                    this.#adoptOpened(recovered);
                } catch (recoveryError) {
                    this.#closed = true;
                    // eslint-disable-next-line preserve-caught-error -- AggregateError already retains both failures; keep the outer database message path-free.
                    throw new AggregateError(
                        [error, recoveryError],
                        "RCS database cleanup failed and the cache could not be reopened"
                    );
                }
            }
            throw error;
        }
    }

    #removeSqliteCompanions(storage: PreparedSqlitePath): void {
        for (const suffix of SQLITE_COMPANION_SUFFIXES) {
            removeOwnerOnlyFile(storage.directory, `${storage.fileName}${suffix}`);
        }
    }

    #cleanupTemporaryDatabase(fileName: string): void {
        for (const suffix of [...SQLITE_COMPANION_SUFFIXES, ""]) {
            try {
                removeOwnerOnlyFile(this.#storage.directory, `${fileName}${suffix}`);
            } catch {
                // A private leftover is safer than following a path that failed owner-only checks.
            }
        }
        try {
            fsyncOwnerOnlyDirectory(this.#storage.directory);
        } catch {
            // The primary rotation failure still propagates and the caller treats cleanup as failed.
        }
    }

    #safeMessageCount(): number {
        try {
            const row = this.#sqlite.prepare("SELECT COUNT(*) AS count FROM rcs_messages").get() as {
                count: number;
            };
            return row.count;
        } catch {
            return 0;
        }
    }

    #admitPhoneEpoch(phoneId: string): string {
        const admittedPhoneId: unknown = phoneId;
        if (!isBoundedRcsPhoneId(admittedPhoneId) || admittedPhoneId.length === 0) {
            throw new Error(INVALID_RCS_PHONE_EPOCH_RESET_MESSAGE);
        }
        return admittedPhoneId;
    }

    #admitProviderEpoch(providerEpoch: string): string {
        if (!isRcsProviderEpoch(providerEpoch)) {
            throw new Error("invalid RCS provider epoch");
        }
        return providerEpoch;
    }

    #retentionNow(): number {
        const now = this.#now();
        if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("RCS retention clock must return epoch ms");
        return now;
    }

    #checkpointWalTruncate(sqlite: Database.Database = this.#sqlite): void {
        const rows = sqlite.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
        if (rows.length !== 1 || rows[0]?.busy !== 0) {
            throw new Error("RCS database WAL is busy; local data cleanup is incomplete");
        }
    }

    // ---- attachments ----

    /**
     * A message's attachments: one per recorded part (the media to download, named by the media id
     * the part was first seen with), and every media with no recorded part as it is.
     */
    getAttachments(messageId: string): RcsSidecarAttachment[] {
        const admittedMessageId = sourceIdOrUndefined(messageId);
        if (!admittedMessageId) return [];
        const rows = this.#admittedAttachmentRows(admittedMessageId);
        const parts = this.#attachmentPartsOf(admittedMessageId);
        if (parts.size === 0) return rows.map(rowToAttachment);
        const attachments: RcsSidecarAttachment[] = [];
        const listedParts = new Set<string>();
        for (const row of rows) {
            const part = parts.get(row.mediaId);
            if (!part) {
                attachments.push(rowToAttachment(row));
                continue;
            }
            if (listedParts.has(part.partId)) continue;
            listedParts.add(part.partId);
            const download = downloadMediaOfPart(part.partId, parts, rows) ?? row;
            const attachment = rowToAttachment(download);
            const first = firstMediaIdOfPart(part.partId, parts);
            if (first !== undefined && first !== download.mediaId) attachment.publicMediaID = first;
            attachments.push(attachment);
        }
        return attachments;
    }

    #admittedAttachmentRows(messageId: string): AdmittedPersistedRcsAttachmentRow[] {
        const rows = this.#db
            .select(RCS_ATTACHMENT_SELECTION)
            .from(rcsAttachmentsTable)
            .innerJoin(rcsMessagesTable, ADMITTED_RCS_ATTACHMENT_PARENT_MESSAGE_SQL)
            .where(and(eq(rcsAttachmentsTable.messageId, messageId), ADMITTED_RCS_ATTACHMENT_SQL))
            .all();
        const admitted: AdmittedPersistedRcsAttachmentRow[] = [];
        for (const row of rows) {
            const classified = classifyPersistedRcsAttachmentRow(row);
            if (classified) admitted.push(classified);
        }
        return admitted;
    }

    /** The parts recorded for a message in the bound pairing, by media id; empty if none or unreadable. */
    #attachmentPartsOf(messageId: string): Map<string, RecordedAttachmentPart> {
        const parts = new Map<string, RecordedAttachmentPart>();
        try {
            const rows = this.#sqlite
                .prepare(
                    `SELECT media_id AS mediaId, part_id AS partId, first_seen AS firstSeen
                     FROM rcs_attachment_parts
                     WHERE message_id = ? AND provider_epoch = (SELECT v FROM rcs_meta WHERE k = 'provider_epoch')`
                )
                .all(messageId) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const mediaId = sourceIdOrUndefined(row["mediaId"]);
                const partId = sourceIdOrUndefined(row["partId"]);
                const firstSeen = row["firstSeen"];
                if (!mediaId || !partId || !isPositiveSafeInteger(firstSeen)) continue;
                parts.set(mediaId, { partId, firstSeen });
            }
        } catch {
            // Listed as before part ids existed.
        }
        return parts;
    }

    /**
     * Exact owner-qualified lookup used by epoch-scoped public attachment identifiers. A media id of
     * a recorded part gives the part's media to download, so a download by the name the app knows
     * fetches the newest copy that has its key.
     */
    getAttachment(messageId: string, mediaId: string): StoredRcsAttachment | undefined {
        const admittedMessageId = sourceIdOrUndefined(messageId);
        const admittedMediaId = sourceIdOrUndefined(mediaId);
        if (!admittedMessageId || !admittedMediaId) return undefined;
        const parts = this.#attachmentPartsOf(admittedMessageId);
        const part = parts.get(admittedMediaId);
        if (part) {
            const download = downloadMediaOfPart(part.partId, parts, this.#admittedAttachmentRows(admittedMessageId));
            if (download) return { messageId: download.messageId, ...rowToAttachment(download) };
        }
        const rows = this.#db
            .select(RCS_ATTACHMENT_SELECTION)
            .from(rcsAttachmentsTable)
            .innerJoin(rcsMessagesTable, ADMITTED_RCS_ATTACHMENT_PARENT_MESSAGE_SQL)
            .where(
                and(
                    eq(rcsAttachmentsTable.messageId, admittedMessageId),
                    eq(rcsAttachmentsTable.mediaId, admittedMediaId),
                    ADMITTED_RCS_ATTACHMENT_SQL
                )
            )
            .limit(1)
            .all();
        const row = rows[0];
        if (!row) return undefined;
        const admitted = classifyPersistedRcsAttachmentRow(row);
        return admitted ? { messageId: admitted.messageId, ...rowToAttachment(admitted) } : undefined;
    }

    // ---- reactions (Prompt 9 reaction-diffing) ----

    /** The last-stored reaction snapshot for a message (the diff baseline). Empty when unseen. */
    getReactions(messageId: string): RcsSidecarReaction[] {
        const admittedMessageId = sourceIdOrUndefined(messageId);
        if (!admittedMessageId) throw new Error(INVALID_REACTION_SNAPSHOT_MESSAGE);
        const rows = this.#db
            .select({
                messageId: rcsReactionsTable.messageId,
                sender: rcsReactionsTable.sender,
                emoji: rcsReactionsTable.emoji,
                messageIdStorageClass: sql<string>`typeof(${rcsReactionsTable.messageId})`,
                senderStorageClass: sql<string>`typeof(${rcsReactionsTable.sender})`,
                emojiStorageClass: sql<string>`typeof(${rcsReactionsTable.emoji})`
            })
            .from(rcsReactionsTable)
            .where(eq(rcsReactionsTable.messageId, admittedMessageId))
            .all();
        const reactions: RcsSidecarReaction[] = [];
        for (const row of rows) {
            const rowMessageId = sourceIdOrUndefined(row.messageId);
            const sender = stringOrUndefined(row.sender);
            const emoji = classifyRcsReactionEmoji(row.emoji);
            if (
                row.messageIdStorageClass !== "text" ||
                row.senderStorageClass !== "text" ||
                row.emojiStorageClass !== "text" ||
                rowMessageId !== admittedMessageId ||
                sender === undefined ||
                emoji === undefined
            ) {
                throw new Error(INVALID_REACTION_SNAPSHOT_MESSAGE);
            }
            reactions.push({ sender, emoji });
        }
        return reactions;
    }

    /**
     * Replace a message's stored reaction snapshot wholesale (delete-then-insert). Called AFTER the
     * listener has diffed the incoming snapshot against {@link getReactions}, so the next frame
     * diffs against this state. The store checks only the message id again: every caller passes a
     * list that classifyRcsSidecarReactionSnapshot accepted, for a message the caller has just saved
     * through upsertMessage or upsertMessageFromSweep. The id is checked before the delete, because
     * one that isRcsSourceId refuses could reach SQLite as another message's id (a lone surrogate
     * becomes U+FFFD) and delete that message's reactions. Deletion and all inserts share one
     * transaction, so a SQLite failure cannot publish a partial snapshot, and a repeated
     * (sender, emoji) pair is stored once.
     */
    replaceReactions(messageId: string, reactions: readonly RcsSidecarReaction[]): void {
        if (!isRcsSourceId(messageId)) throw new Error(INVALID_REACTION_SNAPSHOT_MESSAGE);
        this.#sqlite.transaction(() => {
            this.#db.delete(rcsReactionsTable).where(eq(rcsReactionsTable.messageId, messageId)).run();
            for (const reaction of reactions) {
                this.#db
                    .insert(rcsReactionsTable)
                    .values({ messageId, sender: reaction.sender, emoji: reaction.emoji })
                    .onConflictDoNothing()
                    .run();
            }
        })();
    }

    // ---- cursor ----

    getCursor(convId: string): RcsCursorState | undefined {
        const admittedConvId = sourceIdOrUndefined(convId);
        if (!admittedConvId) return undefined;
        const row = this.#db
            .select({
                convId: rcsCursorTable.convId,
                cursor: rcsCursorTable.cursor,
                backfilledComplete: rcsCursorTable.backfilledComplete
            })
            .from(rcsCursorTable)
            .where(and(eq(rcsCursorTable.convId, admittedConvId), ADMITTED_RCS_BACKFILL_CURSOR_SQL))
            .get();
        if (!row) return undefined;
        const admitted = classifyPersistedRcsBackfillCursorRow(row.convId, row.cursor, row.backfilledComplete);
        if (!admitted || admitted.convId !== admittedConvId) return undefined;
        return { cursor: admitted.cursor, backfilledComplete: admitted.backfilledComplete === 1 };
    }

    setCursor(convId: string, cursor: string | null, backfilledComplete: boolean): void {
        // A cursor is null or a non-empty resume point, and a finished backfill has none.
        if (
            !isRcsSourceId(convId) ||
            (cursor !== null && (typeof cursor !== "string" || cursor.length === 0)) ||
            typeof backfilledComplete !== "boolean" ||
            (backfilledComplete && cursor !== null)
        ) {
            throw new Error(INVALID_BACKFILL_CURSOR_STATE_MESSAGE);
        }
        const row = { convId, cursor, backfilledComplete: backfilledComplete ? 1 : 0 };
        this.#db
            .insert(rcsCursorTable)
            .values(row)
            .onConflictDoUpdate({ target: rcsCursorTable.convId, set: row })
            .run();
    }

    // ---- forward currency: per-conversation watermarks ----

    getSyncState(convId: string): RcsSyncState | undefined {
        const admittedConvId = sourceIdOrUndefined(convId);
        if (!admittedConvId) return undefined;
        const row = this.#db
            .select(RCS_SYNC_STATE_READ_PROJECTION)
            .from(rcsSyncStateTable)
            .where(eq(rcsSyncStateTable.convId, admittedConvId))
            .get();
        if (!row) return undefined;
        const state = projectRcsSyncState(row);
        return state?.convId === admittedConvId ? state : undefined;
    }

    listSyncStates(): RcsSyncState[] {
        const rows = this.#db.select(RCS_SYNC_STATE_READ_PROJECTION).from(rcsSyncStateTable).all();
        const states: RcsSyncState[] = [];
        for (const row of rows) {
            const state = projectRcsSyncState(row);
            if (state) states.push(state);
        }
        return states;
    }

    /**
     * Raise a conversation's high-water mark. MONOTONIC BY CONSTRUCTION — it can only ever move
     * forward, and only for the same `phoneId`.
     *
     * NOT FOR LIVE ARRIVALS. The watermark means "a sweep has proven we hold every message up to
     * here", and one live message proves nothing about the ids beneath it. The live listener used
     * to call this per message, which let a message arriving after an outage hide the whole gap
     * beneath it from the reconciler. Production now moves the watermark only through
     * `recordSweep`; tests use this method to stage one.
     *
     * A watermark that could go backwards would silently re-open a gap the sweep had already
     * closed; one that could be lowered by a stale page would re-sweep forever. So the guard lives
     * in the SQL (`WHERE excluded.hw_msg_id > hw_msg_id`) rather than in a caller that might
     * forget it.
     *
     * A DIFFERENT known `phoneId` means a different id space entirely — a re-pair. Rather than
     * compare incomparable ids, the row resets to the new phone's value.
     *
     * AN EMPTY `phoneId` MEANS "THE CALLER DOES NOT KNOW", NEVER "A DIFFERENT PHONE". This
     * distinction is load-bearing and getting it wrong cost a real bug: the live path called this
     * with no phone id (it has none — only the reconciler polls `/status`), while the reconciler's
     * `recordProbe` stamps the real one on the same row. With a naive `stored <> incoming` test,
     * `'p1' <> ''` is true, so the RE-PAIR RESET branch fired on ordinary live traffic and set the
     * watermark unconditionally — in either direction. Measured: probe stamps `p1`, a live message
     * id 12 arrives, and a watermark of 1600 becomes 12. Both operands must be non-empty and
     * genuinely different before a reset is considered.
     */
    advanceWatermark(convId: string, msgId: string, tsMs: number, phoneId = ""): void {
        const admittedMessageId: unknown = msgId;
        if (typeof admittedMessageId !== "string") {
            throw new Error(INVALID_RCS_FORWARD_WATERMARK_MESSAGE);
        }
        const numeric = numericMessageId(admittedMessageId);
        if (numeric <= 0) return; // non-numeric ids can't participate in an ordering
        const admittedConvId = sourceIdOrUndefined(convId);
        const admittedTimestamp: unknown = tsMs;
        const admittedPhoneId: unknown = phoneId;
        if (!admittedConvId || !isNonnegativeSafeInteger(admittedTimestamp) || !isBoundedRcsPhoneId(admittedPhoneId)) {
            throw new Error(INVALID_RCS_FORWARD_WATERMARK_MESSAGE);
        }
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, phone_id, hw_msg_id, hw_ts_ms)
                 VALUES (@conv, @phone, @id, @ts)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     hw_msg_id = CASE WHEN @phone <> '' AND rcs_sync_state.phone_id <> ''
                                       AND rcs_sync_state.phone_id <> @phone THEN @id
                                      WHEN @id > rcs_sync_state.hw_msg_id THEN @id
                                      ELSE rcs_sync_state.hw_msg_id END,
                     hw_ts_ms  = CASE WHEN @phone <> '' AND rcs_sync_state.phone_id <> ''
                                       AND rcs_sync_state.phone_id <> @phone THEN @ts
                                      WHEN @id > rcs_sync_state.hw_msg_id THEN @ts
                                      ELSE rcs_sync_state.hw_ts_ms END,
                     -- An unknown ('') caller must never ERASE a known phone id either, or the
                     -- next call would see '' stored and the reset branch could never fire again.
                     phone_id  = CASE WHEN @phone <> '' THEN @phone ELSE rcs_sync_state.phone_id END`
            )
            .run({ conv: admittedConvId, phone: admittedPhoneId, id: numeric, ts: admittedTimestamp });
    }

    /**
     * Record what DISCOVERY saw for a conversation — the phone's own `latestMessageID` and
     * timestamp. Deliberately does NOT touch `hw_msg_id`: this is what the phone claims, not
     * what we have. Conflating the two would mark us current with messages we never stored,
     * which is precisely the failure this design exists to make impossible.
     */
    recordProbe(convId: string, latestMessageId: string, convTsMs: number, phoneId = ""): void {
        const admittedConvId = sourceIdOrUndefined(convId);
        const admittedLatestMessageId: unknown = latestMessageId;
        const admittedTimestamp: unknown = convTsMs;
        const admittedPhoneId: unknown = phoneId;
        if (
            !admittedConvId ||
            typeof admittedLatestMessageId !== "string" ||
            !isNonnegativeSafeInteger(admittedTimestamp) ||
            !isBoundedRcsPhoneId(admittedPhoneId)
        ) {
            throw new Error(INVALID_RCS_DISCOVERY_PROBE_MESSAGE);
        }
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, phone_id, conv_latest_id, conv_ts_ms)
                 VALUES (@conv, @phone, @latest, @ts)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     conv_latest_id = @latest,
                     conv_ts_ms     = @ts,
                     phone_id       = CASE WHEN rcs_sync_state.phone_id = '' THEN @phone
                                           ELSE rcs_sync_state.phone_id END`
            )
            .run({
                conv: admittedConvId,
                phone: admittedPhoneId,
                latest: admittedLatestMessageId,
                ts: admittedTimestamp
            });
    }

    /**
     * Commit the outcome of one conversation's sweep.
     *
     * THE WATERMARK MOVES ON `clean` AND NOTHING ELSE. A capped or errored sweep did not prove
     * it read a contiguous run back to the previous watermark, so advancing would claim coverage
     * the sweep never achieved — and because the watermark is the gap gate, that claim is
     * permanent and silent. On those outcomes the next sweep deliberately re-covers exactly the
     * same ground.
     *
     * `outcome` is never terminal. Even `cooldown` is just a long backoff — see `backoffMs`.
     */
    recordSweep(convId: string, result: RcsSweepResult): void {
        const row = sweepRow(convId, result);
        if (!row) throw new Error(INVALID_RCS_SWEEP_RESULT_MESSAGE);
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, hw_msg_id, hw_ts_ms, swept_at, deep_swept_at, attempts, next_attempt_at, outcome, last_error, gap_cursor)
                 VALUES (@conv, @newMax, @newTs, @now, @deepAt, @attempts, @nextAt, @outcome, @error, @gapCursor)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     hw_msg_id       = CASE WHEN @advance = 1 AND @newMax > rcs_sync_state.hw_msg_id
                                            THEN @newMax ELSE rcs_sync_state.hw_msg_id END,
                     -- hw_ts_ms MUST rise with hw_msg_id. It is the DEGRADED gate's only input
                     -- (used when the sidecar sends no latestMessageID); left frozen, that gate
                     -- stays permanently satisfied and the conversation re-sweeps every tick.
                     hw_ts_ms        = CASE WHEN @advance = 1 AND @newMax > rcs_sync_state.hw_msg_id
                                             AND @newTs > rcs_sync_state.hw_ts_ms
                                            THEN @newTs ELSE rcs_sync_state.hw_ts_ms END,
                     swept_at        = @now,
                     deep_swept_at   = CASE WHEN @deep = 1 THEN @now ELSE rcs_sync_state.deep_swept_at END,
                     attempts        = @attempts,
                     next_attempt_at = @nextAt,
                     outcome         = @outcome,
                     last_error      = @error,
                     gap_cursor      = @gapCursor`
            )
            .run(row);
    }

    /**
     * A sweep's variant of {@link upsertMessage}: identical write path, but it can never move a
     * message BACKWARD.
     *
     * A sweep re-reads history, and the phone can hand back a staler view of a message than the
     * live stream already gave us — a page reporting `sent` for something we know is `read`.
     * Applied raw, the user would watch read receipts vanish during a recovery, and a message
     * whose text the page omits would be blanked. So it guards each field a stale page can degrade:
     *
     *   - status (and its raw twin, which must stay consistent with it) only ever advances, by
     *     {@link statusRank};
     *   - non-empty stored text is never replaced by empty incoming text;
     *   - a stored timestamp or sender is never replaced by a missing one.
     *
     * Direction is guarded in the shared write path, where a message stored as ours stays ours for
     * live frames, history backfill and sweeps alike.
     *
     * It then delegates to the same already-classified write path as the live upsert, so the
     * attachment COALESCE merge — which is what stops a keyless re-delivery erasing a learned
     * decryption key — remains shared rather than duplicated.
     *
     * A message that retention already removed is skipped and returns `expired: true` without
     * writing: a history read must not bring back intentionally expired content or restart its
     * retention clock.
     */
    upsertMessageFromSweep(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean; expired?: boolean } {
        const classified = classifyRcsSidecarMessageCore(msg);
        if (!classified) throw new Error(INVALID_MESSAGE_SNAPSHOT_MESSAGE);
        msg = classified;
        const existing = this.#db
            .select({
                status: rcsMessagesTable.status,
                statusRaw: rcsMessagesTable.statusRaw,
                text: rcsMessagesTable.text,
                tsMs: rcsMessagesTable.tsMs,
                sender: rcsMessagesTable.sender
            })
            .from(rcsMessagesTable)
            .where(eq(rcsMessagesTable.id, msg.messageID))
            .get();
        if (!existing) {
            const expired = this.#sqlite
                .prepare("SELECT 1 FROM rcs_expired_messages WHERE msg_id = ?")
                .get(msg.messageID);
            if (expired !== undefined) return { isNew: false, changed: false, expired: true };
            return this.#upsertClassifiedMessage(msg);
        }

        const guarded: RcsSidecarMessage = { ...msg };
        const existingStatusPair = classifyRcsMessageStatusPair(
            existing.status,
            existing.statusRaw === null ? "" : existing.statusRaw
        );
        if (existingStatusPair && statusRank(msg.status) < statusRank(existingStatusPair.status)) {
            guarded.status = existingStatusPair.status;
            // statusRaw must travel with status or the two disagree and the raw value — which is
            // what the app's tombstone/error handling reads — describes a state we rejected.
            guarded.statusRaw = existingStatusPair.statusRaw;
        }
        const existingText = persistedTextOrUndefined(existing.text);
        if (!msg.text && existingText) guarded.text = existingText;
        const existingSender = stringOrUndefined(existing.sender);
        // EVERY field a stale page can degrade, not just the two obvious ones. A sweep page is a
        // re-read of history, and a partial row (missing timestamp, blank sender) would otherwise
        // overwrite good data — a timestamp of 0 in particular re-sorts the message to 1970 and
        // silently moves it in the conversation, which reads as data loss to the user.
        if (!msg.timestampMs && isNonnegativeSafeInteger(existing.tsMs) && existing.tsMs > 0)
            guarded.timestampMs = existing.tsMs;
        if (!msg.sender && existingSender) guarded.sender = existingSender;
        return this.#upsertClassifiedMessage(guarded);
    }

    /** The handle opens eagerly for composition; supervision still verifies it before listeners start. */
    start(): void {
        if (this.#closed || !this.#sqlite.open) throw new Error("RCS cache database is closed");
        this.#owner.verify();
    }

    /** Report retained handle ownership only; schema/security verification remains startup work. */
    health(): HealthStatus {
        const open = !this.#closed && this.#sqlite.open;
        const fallbacks = this.#shortTmpIdFallbacks;
        return open
            ? {
                  ok: true,
                  detail:
                      fallbacks === 0
                          ? "RCS cache database is open"
                          : `RCS cache database is open; ${fallbacks} RCS ${fallbacks === 1 ? "send" : "sends"} used ` +
                            "the long tmp id because no short one could be kept",
                  classification: { state: "healthy", requirement: "required" }
              }
            : {
                  ok: false,
                  detail: "RCS cache database is closed",
                  classification: { state: "unhealthy", requirement: "required" }
              };
    }

    /** Close the dedicated RCS cache connection once its listeners and timers have stopped. */
    close(): void {
        if (this.#closed) return;
        this.#owner.close();
        this.#closed = true;
    }

    stop(): void {
        this.close();
    }
}

/**
 * Google message ids are decimal strings in practice (prod: all 4,496 numeric, 17..16000), but
 * the wire type is a string and nothing guarantees it. Returns 0 for anything that is not a
 * clean non-negative integer so callers can skip it rather than coerce `NaN` into a comparison.
 */
export function numericMessageId(id: string): number {
    if (id.length === 0 || /[^0-9]/.test(id)) return 0;
    const n = Number(id);
    return Number.isSafeInteger(n) ? n : 0;
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

function nonnegativeSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a nonnegative safe integer`);
    }
    return value;
}

function rowToConversation(row: typeof rcsConversationsTable.$inferSelect): RcsSidecarConversation | undefined {
    const conversationID = sourceIdOrUndefined(row.id);
    if (!conversationID) return undefined;
    if (!isNonnegativeSafeInteger(row.lastTsMs)) return undefined;
    const lastMessageTimestampMs = row.lastTsMs;
    const conversationType = stringOrUndefined(row.type);
    if (conversationType === undefined) return undefined;
    const isGroup = booleanFromSqliteFlag(row.isGroup);
    if (isGroup === undefined) return undefined;
    const unread = booleanFromSqliteFlag(row.unread);
    if (unread === undefined) return undefined;
    const name = persistedTextOrUndefined(row.name);
    if (name === undefined) return undefined;
    const lastMessageSnippet = persistedTextOrUndefined(row.snippet);
    if (lastMessageSnippet === undefined) return undefined;
    const participants = projectPersistedRcsConversationParticipants(row.participantsJson);
    if (participants === undefined) return undefined;
    return {
        conversationID,
        type: conversationType,
        name,
        participants,
        isGroup,
        lastMessageSnippet,
        lastMessageTimestampMs,
        unread
    };
}

function rowToMessage(
    row: typeof rcsMessagesTable.$inferSelect,
    loadAttachments: () => RcsSidecarAttachment[]
): CachedRcsSidecarMessage | undefined {
    const identity = classifyRcsMessageIdentity(row.id, row.convId);
    if (!identity) return undefined;
    if (!isNonnegativeSafeInteger(row.tsMs)) return undefined;
    const messageType = classifyRcsMessageType(row.type);
    if (!messageType) return undefined;
    const text = persistedTextOrUndefined(row.text);
    if (text === undefined) return undefined;
    const sender = stringOrUndefined(row.sender);
    if (sender === undefined) return undefined;
    const statusPair = classifyRcsMessageStatusPair(row.status, row.statusRaw === null ? "" : row.statusRaw);
    if (!statusPair) return undefined;
    const senderIsMe = booleanFromSqliteFlag(row.senderIsMe);
    if (senderIsMe === undefined) return undefined;
    const outboundAttempt =
        senderIsMe && isBoundedRcsPhoneId(row.outboundCorrelationPhoneId) && row.outboundCorrelationPhoneId.length > 0
            ? exactRcsAttemptCorrelation(parseRcsAttemptCorrelation(row.outboundCorrelation))
            : undefined;
    return {
        messageID: identity.messageID,
        conversationID: identity.conversationID,
        sender,
        senderIsMe,
        text,
        timestampMs: row.tsMs,
        type: messageType,
        status: statusPair.status,
        statusRaw: statusPair.statusRaw,
        ...(outboundAttempt ? { outboundAttempt } : {}),
        isOld: false,
        attachments: loadAttachments()
    };
}

interface RecordedAttachmentPart {
    partId: string;
    firstSeen: number;
}

function isPositiveSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** The media id a part was first seen with (ties go to the lowest id, so it never flips). */
function firstMediaIdOfPart(partId: string, parts: ReadonlyMap<string, RecordedAttachmentPart>): string | undefined {
    let first: { mediaId: string; seen: number } | undefined;
    for (const [mediaId, part] of parts) {
        if (part.partId !== partId) continue;
        if (!first || part.firstSeen < first.seen || (part.firstSeen === first.seen && mediaId < first.mediaId)) {
            first = { mediaId, seen: part.firstSeen };
        }
    }
    return first?.mediaId;
}

/**
 * The media to download for a part: the most recently first-seen stored media that has its
 * decryption key, or, while none has one, the most recently first-seen (ties go to the highest id).
 */
function downloadMediaOfPart(
    partId: string,
    parts: ReadonlyMap<string, RecordedAttachmentPart>,
    rows: readonly AdmittedPersistedRcsAttachmentRow[]
): AdmittedPersistedRcsAttachmentRow | undefined {
    type Candidate = { row: AdmittedPersistedRcsAttachmentRow; seen: number };
    const isNewer = (candidate: Candidate, current: Candidate | undefined): boolean =>
        !current ||
        candidate.seen > current.seen ||
        (candidate.seen === current.seen && candidate.row.mediaId > current.row.mediaId);
    let newest: Candidate | undefined;
    let newestWithKey: Candidate | undefined;
    for (const row of rows) {
        const part = parts.get(row.mediaId);
        if (part?.partId !== partId) continue;
        const candidate = { row, seen: part.firstSeen };
        if (isNewer(candidate, newest)) newest = candidate;
        if (row.decryptionKey && isNewer(candidate, newestWithKey)) newestWithKey = candidate;
    }
    return (newestWithKey ?? newest)?.row;
}

function rowToAttachment(row: AdmittedPersistedRcsAttachmentRow): RcsSidecarAttachment {
    const out: RcsSidecarAttachment = {
        mediaID: row.mediaId,
        mimeType: row.mimeType ?? "",
        fileName: row.fileName ?? ""
    };
    if (row.sizeBytes != null) out.sizeBytes = row.sizeBytes;
    if (row.decryptionKey != null) out.decryptionKey = row.decryptionKey;
    return out;
}

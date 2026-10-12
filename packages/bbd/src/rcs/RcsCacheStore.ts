import Database from "better-sqlite3";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";
import { isRcsProviderEpoch, isRcsSourceId } from "./rcsProviderIdentity";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, desc, getTableColumns, sql } from "drizzle-orm";
import type { HealthStatus } from "../core/lifecycle";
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
import { classifyRcsSidecarMessageCore } from "./rcsMessageClassification";
import { statusRank } from "./rcsGap";
import {
    exactRcsAttemptCorrelation,
    parseRcsAttemptCorrelation,
    type RcsAttemptCorrelation
} from "./rcsAttemptCorrelation";
import {
    openOwnerOnlySqlite,
    readSqliteFamilyNames,
    type OwnerOnlySqliteHandle
} from "../data/config-db/ownerOnlySqlite";
import {
    appendOwnerOnlyFile,
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    fsyncOwnerOnlyDirectory,
    ownerOnlyFileStats,
    removeOwnerOnlyFile,
    renameOwnerOnlyFile,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";

interface PreparedSqlitePath {
    directory: OwnerOnlyDirectory;
    fileName: string;
    path: string;
}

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
    generationRotated: boolean;
    failed: boolean;
}

export interface RcsCacheClearResult {
    conversationsRemoved: number;
    messagesRemoved: number;
    attachmentsRemoved: number;
    reactionsRemoved: number;
    journalRowsRemoved: number;
    cursorsRemoved: number;
    syncStatesRemoved: number;
}

export type RcsPhoneEpochDisposition = "current" | "unbound" | "reset-required";

const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_MESSAGES = 50_000;
const SQLITE_COMPANION_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const WAL_SETUP_MAX_ATTEMPTS = 20;
const WAL_SETUP_BUSY_TIMEOUT_MS = 100;
const WAL_SETUP_RETRY_DELAY_MS = 10;
const NORMAL_BUSY_TIMEOUT_MS = 5_000;
const WAL_SETUP_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const RETRYABLE_SQLITE_BUSY_CODES = new Set([
    "SQLITE_BUSY",
    "SQLITE_BUSY_RECOVERY",
    "SQLITE_BUSY_SNAPSHOT",
    "SQLITE_BUSY_TIMEOUT"
]);
const INVALID_CONVERSATION_SNAPSHOT_MESSAGE = "invalid RCS conversation snapshot";
const PAUSED_CONVERSATION_WRITE_MESSAGE = "RCS conversation cache writes are paused";
const INVALID_MESSAGE_SNAPSHOT_MESSAGE = "invalid RCS message snapshot";
const INVALID_REACTION_SNAPSHOT_MESSAGE = "invalid RCS reaction snapshot";
const INVALID_INGEST_SEQUENCE_METADATA_MESSAGE = "invalid RCS ingest sequence metadata";
const INVALID_BACKFILL_CURSOR_STATE_MESSAGE = "invalid RCS backfill cursor state";
const INVALID_RCS_PHONE_EPOCH_RESET_MESSAGE = "invalid RCS phone epoch reset";
const INVALID_RCS_FORWARD_WATERMARK_MESSAGE = "invalid RCS forward watermark";
const INVALID_RCS_DISCOVERY_PROBE_MESSAGE = "invalid RCS discovery probe";
const INVALID_RCS_SWEEP_RESULT_MESSAGE = "invalid RCS sweep result";
const INVALID_RCS_INGEST_JOURNAL_MESSAGE = "invalid RCS ingest journal entry";
const INVALID_RCS_SEED_MARKER_MESSAGE = "invalid RCS seed marker";
const INVALID_RCS_INDEX_DEFINITION_MESSAGE = "invalid RCS database index definition";
// Empty means "identity unknown" and would suppress the reconciler's fail-closed epoch reset.
const INVALID_PERSISTED_RCS_PHONE_ID = "\u0000";
const RCS_MESSAGE_STATUSES = new Set(["sending", "sent", "delivered", "read", "failed", "received"]);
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
    ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
    ADMITTED_RCS_MESSAGE_TYPE_SQL,
    ADMITTED_RCS_MESSAGE_TEXT_SQL,
    ADMITTED_RCS_MESSAGE_SENDER_SQL,
    ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
    ADMITTED_RCS_MESSAGE_STATUS_SQL,
    ADMITTED_RCS_MESSAGE_DIRECTION_SQL
);
const RCS_ATTACHMENT_SELECTION = {
    messageId: rcsAttachmentsTable.messageId,
    mediaId: rcsAttachmentsTable.mediaId,
    mimeType: rcsAttachmentsTable.mimeType,
    fileName: rcsAttachmentsTable.fileName,
    sizeBytes: rcsAttachmentsTable.sizeBytes,
    decryptionKey: rcsAttachmentsTable.decryptionKey
};

interface RcsIndexDefinition {
    name: string;
    table: string;
    unique: boolean;
    columns: readonly string[];
    createSql: string;
    dropSql: string;
}

const RCS_INDEX_DEFINITIONS: readonly RcsIndexDefinition[] = [
    {
        name: "idx_rcs_messages_conv",
        table: "rcs_messages",
        unique: false,
        columns: ["conv_id", "ts_ms"],
        createSql: "CREATE INDEX idx_rcs_messages_conv ON rcs_messages (conv_id, ts_ms)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_messages_conv"
    },
    {
        name: "idx_rcs_attachments_media_id",
        table: "rcs_attachments",
        unique: false,
        columns: ["media_id"],
        createSql: "CREATE INDEX idx_rcs_attachments_media_id ON rcs_attachments (media_id)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_attachments_media_id"
    },
    {
        name: "idx_rcs_sync_due",
        table: "rcs_sync_state",
        unique: false,
        columns: ["next_attempt_at"],
        createSql: "CREATE INDEX idx_rcs_sync_due ON rcs_sync_state (next_attempt_at)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_sync_due"
    },
    {
        name: "idx_rcs_ingest_seq",
        table: "rcs_ingest_log",
        unique: true,
        columns: ["seq"],
        createSql: "CREATE UNIQUE INDEX idx_rcs_ingest_seq ON rcs_ingest_log (seq)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_ingest_seq"
    }
];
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

interface AdmittedRcsSweepWriteRow {
    conv: string;
    newMax: number;
    newTs: number;
    advance: number;
    gapCursor: string | null;
    now: number;
    deep: number;
    deepAt: number;
    attempts: number;
    nextAt: number;
    outcome: "clean" | "capped" | "error" | "cooldown";
    error: string | null;
}

interface OwnDataValue {
    present: boolean;
    value?: unknown;
}

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

function classifyRcsConversationIdentity(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

function classifyRcsMessageId(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

function classifyRcsConversationType(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    return value;
}

function classifyRcsConversationBoolean(value: unknown): boolean | undefined {
    if (typeof value !== "boolean") return undefined;
    return value;
}

function projectPersistedRcsConversationFlag(value: unknown): boolean | undefined {
    if (value === 0) return false;
    if (value === 1) return true;
    return undefined;
}

function classifyRcsConversationText(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    return value;
}

function projectPersistedRcsConversationText(value: unknown): string | undefined {
    if (value === null) return "";
    return classifyRcsConversationText(value);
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

function isAdmittedRcsMessageTimestamp(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAdmittedRcsConversationTimestamp(value: unknown): value is number {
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

function projectPersistedRcsMessageText(value: unknown): string | undefined {
    if (value === null) return "";
    if (typeof value === "string") return value;
    return undefined;
}

function classifyRcsMessageSender(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    return undefined;
}

function projectRcsIngestMetadataHead(value: unknown): number | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    if (value === "0") return 0;
    const firstCharacter = value.charAt(0);
    if (firstCharacter < "1" || firstCharacter > "9" || /[^0-9]/.test(value)) return undefined;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || String(parsed) !== value) return undefined;
    return parsed;
}

function projectPersistedRcsIngestSequence(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
    return value;
}

function classifyRcsMessageStatusPair(
    status: unknown,
    statusRaw: unknown
): Pick<RcsSidecarMessage, "status" | "statusRaw"> | undefined {
    if (typeof status !== "string" || !RCS_MESSAGE_STATUSES.has(status)) return undefined;
    if (typeof statusRaw !== "string") return undefined;
    return { status, statusRaw };
}

function projectRcsMessageDirection(value: unknown): boolean | undefined {
    if (value === 0) return false;
    if (value === 1) return true;
    return undefined;
}

function classifyConversationForPersistence(value: unknown): ConversationPersistenceRow | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        const record = value as Record<string, unknown>;

        const id = ownDataValue(record, "conversationID");
        const type = ownDataValue(record, "type");
        if (!id?.present) return undefined;
        const conversationID = classifyRcsConversationIdentity(id.value);
        if (!conversationID) return undefined;
        if (!type?.present) return undefined;
        const conversationType = classifyRcsConversationType(type.value);
        if (conversationType === undefined) return undefined;

        const name = ownDataValue(record, "name");
        const participants = ownDataValue(record, "participants");
        const isGroup = ownDataValue(record, "isGroup");
        const snippet = ownDataValue(record, "lastMessageSnippet");
        const timestamp = ownDataValue(record, "lastMessageTimestampMs");
        const unread = ownDataValue(record, "unread");
        if (!name || !participants || !isGroup || !snippet || !timestamp || !unread) return undefined;

        let nameValue = "";
        if (name.present) {
            const classified = classifyRcsConversationText(name.value);
            if (classified === undefined) return undefined;
            nameValue = classified;
        }

        let participantValues: string[] = [];
        if (participants.present) {
            const classified = classifyRcsConversationParticipants(participants.value);
            if (classified === undefined) return undefined;
            participantValues = classified;
        }

        let isGroupValue = false;
        if (isGroup.present) {
            const classified = classifyRcsConversationBoolean(isGroup.value);
            if (classified === undefined) return undefined;
            isGroupValue = classified;
        }

        let snippetValue = "";
        if (snippet.present) {
            const classified = classifyRcsConversationText(snippet.value);
            if (classified === undefined) return undefined;
            snippetValue = classified;
        }

        let timestampValue = 0;
        if (timestamp.present) {
            if (!isAdmittedRcsConversationTimestamp(timestamp.value)) {
                return undefined;
            }
            timestampValue = timestamp.value;
        }

        let unreadValue = false;
        if (unread.present) {
            const classified = classifyRcsConversationBoolean(unread.value);
            if (classified === undefined) return undefined;
            unreadValue = classified;
        }

        return {
            id: conversationID,
            type: conversationType,
            name: nameValue ? nameValue : null,
            participantsJson: JSON.stringify(participantValues),
            isGroup: isGroupValue ? 1 : 0,
            snippet: snippetValue ? snippetValue : null,
            lastTsMs: timestampValue,
            unread: unreadValue ? 1 : 0
        };
    } catch {
        return undefined;
    }
}

function classifyConversationBatchForPersistence(value: unknown): ConversationPersistenceRow[] | undefined {
    try {
        if (!Array.isArray(value) || utilTypes.isProxy(value)) return undefined;
        const rows: ConversationPersistenceRow[] = [];
        for (let index = 0; index < value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            const row = classifyConversationForPersistence(item.value);
            if (!row) return undefined;
            rows.push(row);
        }
        return rows;
    } catch {
        return undefined;
    }
}

function classifyRcsAttachmentIdentifier(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

function classifyRcsBackfillCursorRow(
    convId: unknown,
    cursor: unknown,
    backfilledComplete: unknown
): AdmittedRcsBackfillCursorRow | undefined {
    const admittedConvId = classifyRcsBackfillConversationId(convId);
    if (!admittedConvId) return undefined;
    if (cursor !== null && (typeof cursor !== "string" || cursor.length === 0)) return undefined;
    if (typeof backfilledComplete !== "boolean") return undefined;
    if (backfilledComplete && cursor !== null) return undefined;
    return {
        convId: admittedConvId,
        cursor,
        backfilledComplete: backfilledComplete ? 1 : 0
    };
}

function classifyRcsBackfillConversationId(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

function classifyPersistedRcsBackfillCursorRow(
    convId: unknown,
    cursor: unknown,
    backfilledComplete: unknown
): AdmittedRcsBackfillCursorRow | undefined {
    const admittedConvId = classifyRcsBackfillConversationId(convId);
    if (!admittedConvId) return undefined;
    if (cursor !== null && (typeof cursor !== "string" || cursor.length === 0)) return undefined;
    if (backfilledComplete !== 0 && backfilledComplete !== 1) return undefined;
    if (backfilledComplete === 1 && cursor !== null) return undefined;
    return { convId: admittedConvId, cursor, backfilledComplete };
}

function classifyOptionalRcsSweepInteger(field: OwnDataValue): number | undefined {
    if (!field.present || field.value === undefined || field.value === null) return 0;
    if (typeof field.value !== "number" || !Number.isSafeInteger(field.value) || field.value < 0) {
        return undefined;
    }
    return field.value;
}

function classifyOptionalRcsSweepBoolean(field: OwnDataValue): boolean | undefined {
    if (!field.present || field.value === undefined || field.value === null) return false;
    return typeof field.value === "boolean" ? field.value : undefined;
}

function classifyOptionalRcsSweepText(field: OwnDataValue, requireNonempty: boolean): string | null | undefined {
    if (!field.present || field.value === undefined || field.value === null) return null;
    if (typeof field.value !== "string" || (requireNonempty && field.value.length === 0)) return undefined;
    return field.value;
}

function classifyRcsSweepOutcome(value: unknown): AdmittedRcsSweepWriteRow["outcome"] | undefined {
    if (value === "clean" || value === "capped" || value === "error" || value === "cooldown") {
        return value;
    }
    return undefined;
}

function classifyRcsSweepWrite(convId: unknown, value: unknown): AdmittedRcsSweepWriteRow | undefined {
    try {
        const admittedConvId = classifyRcsConversationIdentity(convId);
        if (!admittedConvId) return undefined;
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        const record = value as Record<string, unknown>;
        const outcome = ownDataValue(record, "outcome");
        const newMax = ownDataValue(record, "newMax");
        const newMaxTsMs = ownDataValue(record, "newMaxTsMs");
        const deep = ownDataValue(record, "deep");
        const now = ownDataValue(record, "now");
        const nextAttemptAt = ownDataValue(record, "nextAttemptAt");
        const attempts = ownDataValue(record, "attempts");
        const error = ownDataValue(record, "error");
        const gapCursor = ownDataValue(record, "gapCursor");
        if (
            !outcome ||
            !newMax ||
            !newMaxTsMs ||
            !deep ||
            !now ||
            !nextAttemptAt ||
            !attempts ||
            !error ||
            !gapCursor ||
            !outcome.present ||
            !now.present
        ) {
            return undefined;
        }

        const admittedOutcome = classifyRcsSweepOutcome(outcome.value);
        const admittedNow = now.value;
        if (!admittedOutcome || !isAdmittedRcsConversationTimestamp(admittedNow)) return undefined;
        const admittedNewMax = classifyOptionalRcsSweepInteger(newMax);
        const admittedNewTs = classifyOptionalRcsSweepInteger(newMaxTsMs);
        const admittedDeep = classifyOptionalRcsSweepBoolean(deep);
        const admittedNextAt = classifyOptionalRcsSweepInteger(nextAttemptAt);
        const admittedAttempts = classifyOptionalRcsSweepInteger(attempts);
        const admittedError = classifyOptionalRcsSweepText(error, false);
        const admittedGapCursor = classifyOptionalRcsSweepText(gapCursor, true);
        if (
            admittedNewMax === undefined ||
            admittedNewTs === undefined ||
            admittedDeep === undefined ||
            admittedNextAt === undefined ||
            admittedAttempts === undefined ||
            admittedError === undefined ||
            admittedGapCursor === undefined
        ) {
            return undefined;
        }
        if (admittedDeep && admittedOutcome !== "clean") return undefined;
        if (admittedOutcome === "clean" && admittedGapCursor !== null) return undefined;
        if (
            (admittedOutcome === "clean" || admittedOutcome === "capped") &&
            (admittedAttempts !== 0 || admittedError !== null)
        ) {
            return undefined;
        }
        if (admittedOutcome === "clean" && admittedNextAt !== 0) return undefined;

        const advance = admittedOutcome === "clean" && admittedNewMax > 0;
        return {
            conv: admittedConvId,
            newMax: advance ? admittedNewMax : 0,
            newTs: advance ? admittedNewTs : 0,
            advance: advance ? 1 : 0,
            gapCursor: admittedGapCursor,
            now: admittedNow,
            deep: admittedDeep ? 1 : 0,
            deepAt: admittedDeep ? admittedNow : 0,
            attempts: admittedAttempts,
            nextAt: admittedNextAt,
            outcome: admittedOutcome,
            error: admittedError
        };
    } catch {
        return undefined;
    }
}

function classifyPersistedRcsAttachmentRow(
    row: typeof rcsAttachmentsTable.$inferSelect
): AdmittedPersistedRcsAttachmentRow | undefined {
    const messageId = classifyRcsAttachmentIdentifier(row.messageId);
    const mediaId = classifyRcsAttachmentIdentifier(row.mediaId);
    if (!messageId || !mediaId) return undefined;
    if (row.mimeType !== null && typeof row.mimeType !== "string") return undefined;
    if (row.fileName !== null && typeof row.fileName !== "string") return undefined;
    if (
        row.sizeBytes !== null &&
        (typeof row.sizeBytes !== "number" || !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 0)
    ) {
        return undefined;
    }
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

function classifyRcsReactionMessageId(value: unknown): string | undefined {
    if (!isRcsSourceId(value)) return undefined;
    return value;
}

function classifyRcsReactionSender(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    return value;
}

function classifyRcsReactionEmoji(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    return value;
}

function classifyReactionSnapshot(
    messageId: unknown,
    value: unknown
): { messageId: string; reactions: RcsSidecarReaction[] } | undefined {
    try {
        const classifiedMessageId = classifyRcsReactionMessageId(messageId);
        if (!classifiedMessageId) return undefined;
        if (!Array.isArray(value) || utilTypes.isProxy(value)) return undefined;

        const reactions: RcsSidecarReaction[] = [];
        for (let index = 0; index < value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            const member = item.value;
            if (typeof member !== "object" || member === null || Array.isArray(member) || utilTypes.isProxy(member)) {
                return undefined;
            }
            const prototype = Object.getPrototypeOf(member) as unknown;
            if (prototype !== Object.prototype && prototype !== null) return undefined;
            const record = member as Record<string, unknown>;
            const emoji = ownDataValue(record, "emoji");
            const sender = ownDataValue(record, "sender");
            if (!emoji?.present || !sender?.present) return undefined;
            const classifiedEmoji = classifyRcsReactionEmoji(emoji.value);
            const classifiedSender = classifyRcsReactionSender(sender.value);
            if (!classifiedEmoji || classifiedSender === undefined) return undefined;
            reactions.push({ emoji: classifiedEmoji, sender: classifiedSender });
        }
        return { messageId: classifiedMessageId, reactions };
    } catch {
        return undefined;
    }
}

function classifyMessageForPersistence(value: unknown): RcsSidecarMessage | undefined {
    return classifyRcsSidecarMessageCore(value);
}

function isRetryableSqliteBusy(error: unknown): error is Database.SqliteError {
    return error instanceof Database.SqliteError && RETRYABLE_SQLITE_BUSY_CODES.has(error.code);
}

function enableWalMode(sqlite: Database.Database): void {
    // Concurrent fresh processes can collide while SQLite changes the persistent journal mode.
    // Keep each native wait short, release the failed statement, and retry only SQLite's bounded
    // lock-contention classifications so disk, corruption, and permission errors remain immediate.
    sqlite.pragma(`busy_timeout = ${WAL_SETUP_BUSY_TIMEOUT_MS}`);
    for (let attempt = 1; attempt <= WAL_SETUP_MAX_ATTEMPTS; attempt += 1) {
        let mode: unknown;
        try {
            mode = sqlite.pragma("journal_mode = WAL", { simple: true });
        } catch (error) {
            if (!isRetryableSqliteBusy(error) || attempt === WAL_SETUP_MAX_ATTEMPTS) throw error;
            Atomics.wait(WAL_SETUP_RETRY_SIGNAL, 0, 0, WAL_SETUP_RETRY_DELAY_MS);
            continue;
        }

        if (mode !== "wal") throw new Error("RCS database did not enter WAL mode");
        // Only a usable connection reaches startup migrations and ordinary runtime work.
        sqlite.pragma(`busy_timeout = ${NORMAL_BUSY_TIMEOUT_MS}`);
        return;
    }
}

function ensureRetentionColumn(
    sqlite: Database.Database,
    table: "rcs_conversations" | "rcs_messages",
    migratedAt: number
): void {
    const columns = sqlite.pragma(`table_info(${table})`) as { name: string }[];
    if (columns.some(column => column.name === "cached_at_ms")) return;
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN cached_at_ms INTEGER NOT NULL DEFAULT 0`);
    // A legacy row has no trustworthy server-receipt time. Give it one full retention window from
    // this one-time column migration instead of treating DEFAULT 0 as 1970 and deleting the entire
    // cache at boot. Existing columns never refresh malformed/expired timestamps during startup.
    sqlite.prepare(`UPDATE ${table} SET cached_at_ms = ? WHERE cached_at_ms <= 0`).run(migratedAt);
}

function ensureOutboundCorrelationColumns(sqlite: Database.Database): void {
    const columns = sqlite.pragma("table_info(rcs_messages)") as { name: string }[];
    const names = new Set(columns.map(column => column.name));
    if (!names.has("outbound_correlation")) {
        sqlite.exec("ALTER TABLE rcs_messages ADD COLUMN outbound_correlation TEXT");
    }
    if (!names.has("outbound_correlation_phone_id")) {
        sqlite.exec("ALTER TABLE rcs_messages ADD COLUMN outbound_correlation_phone_id TEXT");
    }
}

interface SqliteSchemaObjectRow {
    type: unknown;
    name: unknown;
    tableName: unknown;
}

interface SqliteIndexListRow {
    name: unknown;
    unique: unknown;
    origin: unknown;
    partial: unknown;
}

interface SqliteIndexColumnRow {
    seqno: unknown;
    cid: unknown;
    name: unknown;
    desc: unknown;
    coll: unknown;
    key: unknown;
}

function rcsIndexSchemaRows(sqlite: Database.Database, definition: RcsIndexDefinition): SqliteSchemaObjectRow[] {
    return sqlite
        .prepare(
            `SELECT type, name, tbl_name AS tableName
             FROM main.sqlite_schema
             WHERE name = ? COLLATE NOCASE`
        )
        .all(definition.name) as SqliteSchemaObjectRow[];
}

function hasExactRcsIndex(sqlite: Database.Database, definition: RcsIndexDefinition): boolean {
    const schemaRows = rcsIndexSchemaRows(sqlite, definition);
    if (schemaRows.length !== 1) return false;
    const schema = schemaRows[0]!;
    if (schema.type !== "index" || schema.name !== definition.name || schema.tableName !== definition.table) {
        return false;
    }

    const listed = sqlite.pragma(`main.index_list(${definition.table})`) as SqliteIndexListRow[];
    const matching = listed.filter(row => typeof row.name === "string" && row.name.toLowerCase() === definition.name);
    if (matching.length !== 1) return false;
    const index = matching[0]!;
    if (
        index.name !== definition.name ||
        index.unique !== (definition.unique ? 1 : 0) ||
        index.origin !== "c" ||
        index.partial !== 0
    ) {
        return false;
    }

    const columns = sqlite.pragma(`main.index_xinfo(${definition.name})`) as SqliteIndexColumnRow[];
    if (columns.length !== definition.columns.length + 1) return false;
    for (let position = 0; position < definition.columns.length; position += 1) {
        const column = columns[position]!;
        if (
            column.seqno !== position ||
            typeof column.cid !== "number" ||
            !Number.isInteger(column.cid) ||
            column.cid < 0 ||
            column.name !== definition.columns[position] ||
            column.desc !== 0 ||
            column.coll !== "BINARY" ||
            column.key !== 1
        ) {
            return false;
        }
    }

    // These are ordinary rowid tables, so the only non-key xinfo row must be the implicit rowid.
    const auxiliary = columns[definition.columns.length]!;
    return (
        auxiliary.seqno === definition.columns.length &&
        auxiliary.cid === -1 &&
        auxiliary.name === null &&
        auxiliary.desc === 0 &&
        auxiliary.coll === "BINARY" &&
        auxiliary.key === 0
    );
}

function ensureExactRcsIndexes(sqlite: Database.Database): void {
    try {
        for (const definition of RCS_INDEX_DEFINITIONS) {
            const schemaRows = rcsIndexSchemaRows(sqlite, definition);
            if (schemaRows.length > 1 || schemaRows.some(row => row.type !== "index")) {
                throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
            }
            if (schemaRows.length === 0) {
                sqlite.exec(definition.createSql);
            } else if (!hasExactRcsIndex(sqlite, definition)) {
                sqlite.exec(definition.dropSql);
                sqlite.exec(definition.createSql);
            }
            if (!hasExactRcsIndex(sqlite, definition)) {
                throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
            }
        }
    } catch {
        // Schema SQL and hostile on-disk details are private; startup exposes one fixed failure.
        throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
    }
}

/** Descriptor-backed repair is safe only before the SQLite owner opens this database. */
function secureSqliteFiles(directory: OwnerOnlyDirectory, fileName: string): void {
    assertOwnerOnlyDirectory(directory);
    const names = readSqliteFamilyNames(directory.path, fileName);
    for (const name of names) ownerOnlyFileStats(directory, name);
    assertOwnerOnlyDirectory(directory);
}

function prepareSqliteChild(directory: OwnerOnlyDirectory, fileName: string): PreparedSqlitePath {
    if (!fileName || fileName === "." || fileName === ".." || path.basename(fileName) !== fileName) {
        throw new Error("RCS database file name must be one direct path segment");
    }
    secureSqliteFiles(directory, fileName);
    if (ownerOnlyFileStats(directory, fileName) === null) {
        // SQLite must open by pathname, so create the inode privately first. SQLite derives WAL,
        // SHM, and rollback-journal permissions from this database mode.
        appendOwnerOnlyFile(directory, fileName, Buffer.alloc(0));
    }
    secureSqliteFiles(directory, fileName);
    return { directory, fileName, path: path.join(directory.path, fileName) };
}

function prepareSqlitePath(dbPath: string): PreparedSqlitePath {
    if (!path.isAbsolute(dbPath)) throw new Error("RCS database path must be absolute");

    const directory = ensureOwnerOnlyDirectory(path.dirname(dbPath));
    return prepareSqliteChild(directory, path.basename(dbPath));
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
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function projectRcsGeneration(value: unknown): string {
    return typeof value === "string" && value.length > 0 ? value : "";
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
    /** The raw handle, kept for the seeding + counter statements Drizzle can't express. */
    #sqlite: Database.Database;
    #owner: OwnerOnlySqliteHandle;
    readonly #storage: PreparedSqlitePath;
    readonly #now: () => number;
    readonly #retentionMs: number;
    readonly #maxMessages: number;
    #closed = false;
    #conversationWritesPaused = false;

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
                    sqlite.exec(
                        `CREATE TABLE IF NOT EXISTS rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL,
                 cached_at_ms INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL, outbound_correlation TEXT,
                 outbound_correlation_phone_id TEXT,
                 cached_at_ms INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS rcs_attachments (
                 message_id TEXT NOT NULL, media_id TEXT NOT NULL, mime_type TEXT, file_name TEXT,
                 size_bytes INTEGER, decryption_key TEXT, PRIMARY KEY (message_id, media_id)
             );
             CREATE TABLE IF NOT EXISTS rcs_reactions (
                 message_id TEXT NOT NULL, sender TEXT NOT NULL, emoji TEXT NOT NULL,
                 PRIMARY KEY (message_id, sender, emoji)
             );
             CREATE TABLE IF NOT EXISTS rcs_cursor (
                 conv_id TEXT PRIMARY KEY, cursor TEXT, backfilled_complete INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rcs_sync_state (
                 conv_id         TEXT PRIMARY KEY,
                 phone_id        TEXT    NOT NULL DEFAULT '',
                 hw_msg_id       INTEGER NOT NULL DEFAULT 0,
                 hw_ts_ms        INTEGER NOT NULL DEFAULT 0,
                 conv_latest_id  TEXT    NOT NULL DEFAULT '',
                 conv_ts_ms      INTEGER NOT NULL DEFAULT 0,
                 swept_at        INTEGER NOT NULL DEFAULT 0,
                 deep_swept_at   INTEGER NOT NULL DEFAULT 0,
                 attempts        INTEGER NOT NULL DEFAULT 0,
                 next_attempt_at INTEGER NOT NULL DEFAULT 0,
                 outcome         TEXT    NOT NULL DEFAULT '',
                 last_error      TEXT,
                 gap_cursor      TEXT
             );
             -- The app-facing journal — "what has this server learned, and in what order?" A monotonic
             -- per-message sequence so a client can ask "everything since N" instead of relying on
             -- having been connected at the right instant. seq is UNIQUE, so a message appears exactly
             -- once; re-journalling a changed message MOVES it to the head rather than duplicating it.
             CREATE TABLE IF NOT EXISTS rcs_ingest_log (
                 msg_id TEXT PRIMARY KEY,
                 seq    INTEGER NOT NULL
             );
             -- Tiny key/value table: the journal counter ('seq'), the 'generation' uuid, the one-shot
             -- 'seeded' and 'legacy_walks_reset' markers, and the paired-phone markers ('phone_epoch',
             -- 'provider_epoch', 'phone_epoch_cleanup_required').
             -- 'generation' exists so a deleted or restored rcs.db cannot silently suppress everything:
             -- a new file mints a new uuid, and a client whose stored generation no longer matches
             -- knows to reset its cursor rather than trusting a sequence number from a different
             -- history. Retention mints a new one when it removes messages or unreadable journal rows,
             -- and so does every local erase.
             CREATE TABLE IF NOT EXISTS rcs_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
             -- Ids (no content) of messages retention removed, so a later sweep does not store them
             -- again. ensureExactRcsIndexes checks only its own index list, and an older Gator
             -- ignores an extra table.
             CREATE TABLE IF NOT EXISTS rcs_expired_messages (msg_id TEXT PRIMARY KEY);`
                    );
                    ensureExactRcsIndexes(sqlite);
                    const migratedAt = this.#retentionNow();
                    ensureRetentionColumn(sqlite, "rcs_conversations", migratedAt);
                    ensureRetentionColumn(sqlite, "rcs_messages", migratedAt);
                    ensureOutboundCorrelationColumns(sqlite);
                    this.#seedForwardState(sqlite);
                    this.#resetLegacyUnfinishedWalks(sqlite);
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

    /**
     * One-shot seeding of the forward-currency tables from the history already on disk. The
     * caller holds the constructor's immediate startup transaction across DDL, retention-column
     * repair, generation recovery, this marker decision, and every seed write. Generation identity
     * is admitted on every boot; journal and watermark seeding are no-ops after the marker exists.
     *
     * GUARDED BY A `seeded` MARKER RATHER THAN RELYING ON `INSERT OR IGNORE` ALONE. The plan
     * called the raw statements self-idempotent, and for the rows they touch they are — but
     * re-running them is not merely wasteful, it is subtly WRONG. `rcs_ingest_log.seq` carries a
     * UNIQUE index, and the seed assigns `ROW_NUMBER()` over all of `rcs_messages`. On a second
     * run any message that reached `rcs_messages` WITHOUT a journal entry (the backward backfill
     * writes messages and deliberately does not journal them) would be handed a row number that
     * some existing row already owns, and `INSERT OR IGNORE` would swallow the collision — so the
     * message would be silently skipped rather than journalled. A marker makes "seed exactly once"
     * explicit instead of emergent.
     *
     * Journal and watermark seeding is additive. Generation recovery replaces only an unusable file
     * identity; message, journal, watermark, and cursor state is not touched, reset, or redefined.
     */
    #seedForwardState(sqlite: Database.Database): void {
        const generationRow = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as
            { v: unknown } | undefined;
        if (!projectRcsGeneration(generationRow?.v)) {
            // A missing or malformed file identity cannot safely anchor a resumable client cursor.
            sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('generation', ?)").run(randomUUID());
        }

        const already = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seeded'").get() as { v: unknown } | undefined;
        if (already) {
            if (typeof already.v !== "string" || already.v.length === 0) {
                throw new Error(INVALID_RCS_SEED_MARKER_MESSAGE);
            }
            return;
        }

        // Seed the journal from admitted identity/timestamp rows, in (ts, id) order, so a client's
        // first pull starts at the head rather than replaying the entire cache as "new". The fixed
        // literal is Number.MAX_SAFE_INTEGER; raw sqlite.exec cannot bind the Drizzle fragments.
        sqlite.exec(
            `INSERT OR IGNORE INTO rcs_ingest_log (msg_id, seq)
                   SELECT id, ROW_NUMBER() OVER (ORDER BY ts_ms, CAST(id AS INTEGER))
                   FROM rcs_messages
                   WHERE typeof(id) = 'text'
                     AND id <> ''
                     AND typeof(conv_id) = 'text'
                     AND conv_id <> ''
                     AND typeof(ts_ms) = 'integer'
                     AND ts_ms >= 0
                     AND ts_ms <= 9007199254740991;`
        );
        sqlite.exec(
            `INSERT OR IGNORE INTO rcs_meta (k, v)
                   VALUES ('seq', (SELECT COALESCE(MAX(seq), 0) FROM rcs_ingest_log));`
        );

        // Seed watermarks only from that same admitted history and clean positive safe decimal ids,
        // matching numericMessageId plus advanceWatermark's zero rejection. Comparing byte and text
        // lengths rejects embedded NUL before SQLite's C-string GLOB semantics can truncate it.
        sqlite.exec(
            `INSERT OR IGNORE INTO rcs_sync_state (conv_id, hw_msg_id, hw_ts_ms)
                   SELECT conv_id, MAX(CAST(id AS INTEGER)), MAX(ts_ms)
                   FROM rcs_messages
                   WHERE typeof(id) = 'text'
                     AND id <> ''
                     AND typeof(conv_id) = 'text'
                     AND conv_id <> ''
                     AND length(CAST(id AS BLOB)) = length(id)
                     AND id NOT GLOB '*[^0-9]*'
                     AND CAST(id AS INTEGER) > 0
                     AND CAST(id AS INTEGER) <= 9007199254740991
                     AND typeof(ts_ms) = 'integer'
                     AND ts_ms >= 0
                     AND ts_ms <= 9007199254740991
                   GROUP BY conv_id;`
        );

        sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seeded', ?)").run(String(Date.now()));
    }

    /**
     * One-time repair for walks that an older Gator left unfinished.
     *
     * Older builds raised `hw_msg_id` on every live message, even while a walk was paused with a
     * saved `gap_cursor`. This build stops a resumed walk once it reads back to that watermark (see
     * needsSweep), so a raised one could end the walk early and skip the messages below it for
     * good. On the first start of this build, each row with a saved cursor goes back to watermark 0:
     * its walk resumes from the cursor as a never-swept walk and reads to the end, as the older build
     * would have. The marker is set even for an empty file, so rows this build writes are never reset.
     */
    #resetLegacyUnfinishedWalks(sqlite: Database.Database): void {
        if (sqlite.prepare("SELECT 1 FROM rcs_meta WHERE k = 'legacy_walks_reset'").get()) return;
        // The same test getSyncState uses: only a non-empty text cursor is a saved place to resume.
        sqlite
            .prepare(
                `UPDATE rcs_sync_state SET hw_msg_id = 0, hw_ts_ms = 0
                 WHERE typeof(gap_cursor) = 'text' AND gap_cursor <> ''`
            )
            .run();
        sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('legacy_walks_reset', '1')").run();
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

    upsertConversation(conv: RcsSidecarConversation): void {
        this.#assertConversationWritesOpen();
        const row = classifyConversationForPersistence(conv);
        if (!row) throw new Error(INVALID_CONVERSATION_SNAPSHOT_MESSAGE);
        this.#upsertConversationRow(row);
    }

    upsertConversations(convs: readonly RcsSidecarConversation[]): void {
        this.#assertConversationWritesOpen();
        const rows = classifyConversationBatchForPersistence(convs);
        if (!rows) throw new Error(INVALID_CONVERSATION_SNAPSHOT_MESSAGE);
        this.#sqlite.transaction(() => {
            for (const row of rows) this.#upsertConversationRow(row);
        })();
    }

    getConversation(id: string): RcsSidecarConversation | undefined {
        const conversationID = classifyRcsConversationIdentity(id);
        if (!conversationID) return undefined;
        const row = this.#db
            .select()
            .from(rcsConversationsTable)
            .where(
                and(
                    eq(rcsConversationsTable.id, conversationID),
                    ADMITTED_RCS_CONVERSATION_IDENTITY_SQL,
                    ADMITTED_RCS_CONVERSATION_TIMESTAMP_SQL,
                    ADMITTED_RCS_CONVERSATION_TYPE_SQL,
                    ADMITTED_RCS_CONVERSATION_FLAG_PAIR_SQL,
                    ADMITTED_RCS_CONVERSATION_DISPLAY_TEXT_SQL,
                    ADMITTED_RCS_CONVERSATION_PARTICIPANT_STORAGE_SQL
                )
            )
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
                and(
                    eq(rcsConversationsTable.id, rcsMessagesTable.convId),
                    ADMITTED_RCS_CONVERSATION_IDENTITY_SQL,
                    ADMITTED_RCS_CONVERSATION_TIMESTAMP_SQL,
                    ADMITTED_RCS_CONVERSATION_TYPE_SQL,
                    ADMITTED_RCS_CONVERSATION_FLAG_PAIR_SQL,
                    ADMITTED_RCS_CONVERSATION_DISPLAY_TEXT_SQL,
                    ADMITTED_RCS_CONVERSATION_PARTICIPANT_STORAGE_SQL
                )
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
            const convId = classifyRcsConversationIdentity(candidate.convId);
            if (!convId) continue;
            const storedConversationId = classifyRcsConversationIdentity(candidate.storedConversationId);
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
            if (!newest || !isAdmittedRcsMessageTimestamp(newest.tsMs)) continue;
            const newestIdentity = classifyRcsMessageIdentity(newest.id, newest.convId);
            if (!newestIdentity || newestIdentity.conversationID !== convId) continue;
            const newestType = classifyRcsMessageType(newest.type);
            if (!newestType) continue;
            const newestText = projectPersistedRcsMessageText(newest.text);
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
            const participant = sender ? classifyRcsMessageSender(sender.sender) : undefined;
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
            .where(
                and(
                    ADMITTED_RCS_CONVERSATION_IDENTITY_SQL,
                    ADMITTED_RCS_CONVERSATION_TIMESTAMP_SQL,
                    ADMITTED_RCS_CONVERSATION_TYPE_SQL,
                    ADMITTED_RCS_CONVERSATION_FLAG_PAIR_SQL,
                    ADMITTED_RCS_CONVERSATION_DISPLAY_TEXT_SQL,
                    ADMITTED_RCS_CONVERSATION_PARTICIPANT_STORAGE_SQL
                )
            )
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
     * status or text actually advanced, so the listener can push a status update (delivered/read/
     * edit) but SKIP a re-delivery that changed nothing but the reaction snapshot (reactions ride
     * on message frames and are relayed separately — pushing them would wake the device for nothing).
     */
    upsertMessage(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        const classified = classifyMessageForPersistence(msg);
        if (!classified) throw new Error(INVALID_MESSAGE_SNAPSHOT_MESSAGE);
        return this.#upsertClassifiedMessage(classified);
    }

    #upsertClassifiedMessage(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        return this.#sqlite.transaction(() => {
            const existing = this.#db
                .select({
                    id: rcsMessagesTable.id,
                    status: rcsMessagesTable.status,
                    text: rcsMessagesTable.text,
                    outboundCorrelation: rcsMessagesTable.outboundCorrelation,
                    outboundCorrelationPhoneId: rcsMessagesTable.outboundCorrelationPhoneId,
                    cachedAtMs: rcsMessagesTable.cachedAtMs
                })
                .from(rcsMessagesTable)
                .where(eq(rcsMessagesTable.id, msg.messageID))
                .get();
            const incomingCorrelation = msg.senderIsMe && parseRcsAttemptCorrelation(msg.tmpID) ? msg.tmpID : undefined;
            const incomingPhoneId =
                msg.senderIsMe && isBoundedRcsPhoneId(msg.phoneID) && msg.phoneID.length > 0 ? msg.phoneID : undefined;
            const storedCorrelation = existing?.outboundCorrelation ?? undefined;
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
                } else if (!retainedCorrelation && incomingCorrelation) {
                    retainedCorrelation = incomingCorrelation;
                    retainedCorrelationPhoneId = incomingPhoneId;
                }
            }
            const row = {
                id: msg.messageID,
                convId: msg.conversationID,
                sender: msg.sender,
                senderIsMe: msg.senderIsMe ? 1 : 0,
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
            const changed = existing != null && (existing.status !== row.status || existing.text !== row.text);
            return { isNew: existing == null, changed };
        })();
    }

    getMessage(id: string): CachedRcsSidecarMessage | undefined {
        const admittedMessageId = classifyRcsMessageId(id);
        if (!admittedMessageId) return undefined;
        const row = this.#db
            .select()
            .from(rcsMessagesTable)
            .where(
                and(
                    eq(rcsMessagesTable.id, admittedMessageId),
                    ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
                    ADMITTED_RCS_MESSAGE_TYPE_SQL,
                    ADMITTED_RCS_MESSAGE_TEXT_SQL,
                    ADMITTED_RCS_MESSAGE_SENDER_SQL,
                    ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
                    ADMITTED_RCS_MESSAGE_STATUS_SQL,
                    ADMITTED_RCS_MESSAGE_DIRECTION_SQL
                )
            )
            .get();
        if (!row) return undefined;
        return rowToMessage(row, () => this.getAttachments(row.id));
    }

    /** Exact outbound correlation retained only inside the matching paired-phone namespace. */
    getOutboundAttempt(id: string, phoneId: string | undefined): RcsAttemptCorrelation | undefined {
        const admittedMessageId = classifyRcsMessageId(id);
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
     */
    listMessages(convId: string, limit?: number): CachedRcsSidecarMessage[] {
        const admittedConvId = classifyRcsConversationIdentity(convId);
        if (!admittedConvId) return [];
        const admittedLimit = limit == null ? undefined : nonnegativeSafeInteger(limit, "limit");
        const q = this.#db
            .select()
            .from(rcsMessagesTable)
            .where(
                and(
                    eq(rcsMessagesTable.convId, admittedConvId),
                    ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
                    ADMITTED_RCS_MESSAGE_TYPE_SQL,
                    ADMITTED_RCS_MESSAGE_TEXT_SQL,
                    ADMITTED_RCS_MESSAGE_SENDER_SQL,
                    ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
                    ADMITTED_RCS_MESSAGE_STATUS_SQL,
                    ADMITTED_RCS_MESSAGE_DIRECTION_SQL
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
        const admittedConvId = convId === undefined ? undefined : classifyRcsConversationIdentity(convId);
        if (convId !== undefined && !admittedConvId) return 0;
        const admittedMessageRow = and(
            ADMITTED_RCS_MESSAGE_IDENTITY_SQL,
            ADMITTED_RCS_MESSAGE_TYPE_SQL,
            ADMITTED_RCS_MESSAGE_TEXT_SQL,
            ADMITTED_RCS_MESSAGE_SENDER_SQL,
            ADMITTED_RCS_MESSAGE_TIMESTAMP_SQL,
            ADMITTED_RCS_MESSAGE_STATUS_SQL,
            ADMITTED_RCS_MESSAGE_DIRECTION_SQL
        );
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
     * Attachments (including decryption keys), reactions, and journal rows are deleted with their
     * message. The removed ids (no content) are remembered in `rcs_expired_messages`, so a sweep
     * that reads them from the phone again does not store them again.
     * Forward/backfill cursor tables deliberately survive: deleting them would make the
     * reconciler re-download intentionally expired history. When journaled history is removed, the
     * existing generation UUID rotates once to preserve an unambiguous reset boundary for any
     * consumer of the journal API. That API is not currently exposed by a production route, so this
     * is an internal consistency seam rather than a reset signal delivered to today's clients. At
     * steady-state expiry it can rotate on each hourly cleanup pass that removes messages.
     */
    runRetention(): RcsCacheRetentionResult {
        const empty = (failed: boolean): RcsCacheRetentionResult => ({
            ageRemoved: 0,
            countRemoved: 0,
            messagesRemoved: 0,
            dependentRowsRemoved: 0,
            conversationsRemoved: 0,
            remainingMessages: this.#safeMessageCount(),
            generationRotated: false,
            failed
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

                    // Clean historical orphans left by older builds, even when this pass selected no
                    // message. If an unreadable journal row disappears, rotate the internal generation
                    // so any journal consumer can detect that its sequence cursor spans a retention gap.
                    for (const sql of [
                        "DELETE FROM rcs_attachments WHERE NOT EXISTS (SELECT 1 FROM rcs_messages WHERE id = rcs_attachments.message_id)",
                        "DELETE FROM rcs_reactions WHERE NOT EXISTS (SELECT 1 FROM rcs_messages WHERE id = rcs_reactions.message_id)"
                    ]) {
                        dependentRowsRemoved += this.#sqlite.prepare(sql).run().changes;
                    }
                    const invalidJournalRemoved = this.#sqlite
                        .prepare(
                            `DELETE FROM rcs_ingest_log
                         WHERE typeof(msg_id) <> 'text'
                            OR msg_id = ''
                            OR typeof(seq) <> 'integer'
                            OR seq < 1
                            OR seq > ?
                            OR NOT EXISTS (
                                SELECT 1 FROM rcs_messages AS message
                                WHERE typeof(message.id) = 'text'
                                  AND message.id <> ''
                                  AND typeof(message.conv_id) = 'text'
                                  AND message.conv_id <> ''
                                  AND message.id = rcs_ingest_log.msg_id
                            )`
                        )
                        .run(Number.MAX_SAFE_INTEGER).changes;
                    dependentRowsRemoved += invalidJournalRemoved;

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
                    const generationRotated = messagesRemoved > 0 || invalidJournalRemoved > 0;
                    if (generationRotated) {
                        this.#sqlite
                            .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('generation', ?)")
                            .run(randomUUID());
                    }
                    const remainingMessages = this.#safeMessageCount();
                    return {
                        ageRemoved,
                        countRemoved,
                        messagesRemoved,
                        dependentRowsRemoved,
                        conversationsRemoved,
                        remainingMessages,
                        generationRotated,
                        failed: false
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
     * Erase every identifier-scoped row before accepting a different paired phone. Message,
     * conversation, attachment, reaction, and cursor identifiers are only unique inside one phone
     * epoch, so retaining any of them would let a reused id inherit the old phone's content.
     */
    clearForPhoneEpoch(phoneId: string): RcsCacheClearResult {
        const admittedPhoneId = this.#admitPhoneEpoch(phoneId);
        return this.#clearSessionData({ phoneId: admittedPhoneId });
    }

    /** Erase all pairing-scoped data and atomically bind the replacement DB to the exact pairing. */
    clearForProviderEpoch(phoneId: string, providerEpoch: string): RcsCacheClearResult {
        return this.#clearSessionData({
            phoneId: this.#admitPhoneEpoch(phoneId),
            providerEpoch: this.#admitProviderEpoch(providerEpoch)
        });
    }

    /**
     * Compare the persisted cache owner without changing it. A missing/malformed marker grants no
     * ownership over retained rows: old installations get one conservative reset instead of
     * guessing that unscoped identifiers belong to the current phone. Even an empty unbound cache
     * must pass through the caller's media-first reset because decrypted files live outside SQLite.
     */
    phoneEpochDisposition(phoneId: string): RcsPhoneEpochDisposition {
        const admittedPhoneId = this.#admitPhoneEpoch(phoneId);
        const cleanupRequired = this.#sqlite
            .prepare("SELECT 1 FROM rcs_meta WHERE k = 'phone_epoch_cleanup_required' LIMIT 1")
            .get();
        if (cleanupRequired !== undefined) return "reset-required";
        const row = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'phone_epoch'").get() as
            { v: unknown } | undefined;
        if (isBoundedRcsPhoneId(row?.v) && row.v.length > 0) {
            return row.v === admittedPhoneId ? "current" : "reset-required";
        }
        return this.#hasLogicalSessionData() ? "reset-required" : "unbound";
    }

    /**
     * Compare both physical-phone and pairing-generation ownership. A pre-upgrade DB that has only
     * `phone_epoch` is deliberately untrusted and receives one conservative media-first reset.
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
     * Shared all-or-nothing logical erase and physical scrub for unpair and observed phone changes.
     * The journal generation changes and its sequence returns to zero, so no previous epoch cursor
     * can be mistaken for current history. The replacement database optionally carries the new
     * phone marker in the same atomic pathname swap.
     */
    #clearSessionData(identity?: { phoneId: string; providerEpoch?: string }): RcsCacheClearResult {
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

            this.#sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('generation', ?)").run(randomUUID());
            this.#sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seq', '0')").run();

            return {
                conversationsRemoved,
                messagesRemoved,
                attachmentsRemoved,
                reactionsRemoved,
                journalRowsRemoved,
                cursorsRemoved,
                syncStatesRemoved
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
    #rotateDatabaseFiles(identity?: { phoneId: string; providerEpoch?: string }): void {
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
                if (identity.providerEpoch !== undefined) {
                    temporary.sqlite
                        .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('provider_epoch', ?)")
                        .run(identity.providerEpoch);
                }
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

    #hasLogicalSessionData(): boolean {
        const row = this.#sqlite
            .prepare(
                `SELECT CASE WHEN
                    EXISTS (SELECT 1 FROM rcs_conversations) OR
                    EXISTS (SELECT 1 FROM rcs_messages) OR
                    EXISTS (SELECT 1 FROM rcs_attachments) OR
                    EXISTS (SELECT 1 FROM rcs_reactions) OR
                    EXISTS (SELECT 1 FROM rcs_cursor) OR
                    EXISTS (SELECT 1 FROM rcs_sync_state) OR
                    EXISTS (SELECT 1 FROM rcs_ingest_log)
                 THEN 1 ELSE 0 END AS present`
            )
            .get() as { present: unknown };
        return row.present === 1;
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

    getAttachments(messageId: string): RcsSidecarAttachment[] {
        const admittedMessageId = classifyRcsAttachmentIdentifier(messageId);
        if (!admittedMessageId) return [];
        const rows = this.#db
            .select(RCS_ATTACHMENT_SELECTION)
            .from(rcsAttachmentsTable)
            .innerJoin(rcsMessagesTable, ADMITTED_RCS_ATTACHMENT_PARENT_MESSAGE_SQL)
            .where(and(eq(rcsAttachmentsTable.messageId, admittedMessageId), ADMITTED_RCS_ATTACHMENT_SQL))
            .all();
        const attachments: RcsSidecarAttachment[] = [];
        for (const row of rows) {
            const admitted = classifyPersistedRcsAttachmentRow(row);
            if (admitted) attachments.push(rowToAttachment(admitted));
        }
        return attachments;
    }

    /** Look up one attachment by its mediaID (Prompt 6's `POST /media/:mediaID` route). */
    getAttachmentByMediaId(mediaId: string): StoredRcsAttachment | undefined {
        const admittedMediaId = classifyRcsAttachmentIdentifier(mediaId);
        if (!admittedMediaId) return undefined;
        const rows = this.#db
            .select(RCS_ATTACHMENT_SELECTION)
            .from(rcsAttachmentsTable)
            .innerJoin(rcsMessagesTable, ADMITTED_RCS_ATTACHMENT_PARENT_MESSAGE_SQL)
            .where(and(eq(rcsAttachmentsTable.mediaId, admittedMediaId), ADMITTED_RCS_ATTACHMENT_SQL))
            .limit(2)
            .all();
        if (rows.length !== 1) return undefined;
        const row = rows[0];
        if (!row) return undefined;
        const admitted = classifyPersistedRcsAttachmentRow(row);
        return admitted ? { messageId: admitted.messageId, ...rowToAttachment(admitted) } : undefined;
    }

    /** Exact owner-qualified lookup used by epoch-scoped public attachment identifiers. */
    getAttachment(messageId: string, mediaId: string): StoredRcsAttachment | undefined {
        const admittedMessageId = classifyRcsAttachmentIdentifier(messageId);
        const admittedMediaId = classifyRcsAttachmentIdentifier(mediaId);
        if (!admittedMessageId || !admittedMediaId) return undefined;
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
        const admittedMessageId = classifyRcsReactionMessageId(messageId);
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
            const rowMessageId = classifyRcsReactionMessageId(row.messageId);
            const sender = classifyRcsReactionSender(row.sender);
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
     * diffs against this state. Validate the complete replacement first, then keep deletion and all
     * inserts in one transaction so a bad row or SQLite failure cannot publish a partial snapshot.
     */
    replaceReactions(messageId: unknown, reactions: unknown): void {
        const classified = classifyReactionSnapshot(messageId, reactions);
        if (!classified) throw new Error(INVALID_REACTION_SNAPSHOT_MESSAGE);

        this.#sqlite.transaction(() => {
            this.#db.delete(rcsReactionsTable).where(eq(rcsReactionsTable.messageId, classified.messageId)).run();
            for (const reaction of classified.reactions) {
                this.#db
                    .insert(rcsReactionsTable)
                    .values({ messageId: classified.messageId, sender: reaction.sender, emoji: reaction.emoji })
                    .onConflictDoNothing()
                    .run();
            }
        })();
    }

    // ---- cursor ----

    getCursor(convId: string): RcsCursorState | undefined {
        const admittedConvId = classifyRcsBackfillConversationId(convId);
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
        const row = classifyRcsBackfillCursorRow(convId, cursor, backfilledComplete);
        if (!row) throw new Error(INVALID_BACKFILL_CURSOR_STATE_MESSAGE);
        this.#db
            .insert(rcsCursorTable)
            .values(row)
            .onConflictDoUpdate({ target: rcsCursorTable.convId, set: row })
            .run();
    }

    // ---- forward currency: the ingest journal ----

    /** The uuid minted for THIS `rcs.db` file. A client whose stored value differs must reset. */
    generation(): string {
        const row = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as
            { v: unknown } | undefined;
        return projectRcsGeneration(row?.v);
    }

    /** Current journal head. A client that has seen this seq is fully caught up. */
    currentSeq(): number {
        const metadataRow = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").get() as
            { v: unknown } | undefined;
        const metadataHead = projectRcsIngestMetadataHead(metadataRow?.v);
        if (metadataHead === undefined) {
            throw new Error(INVALID_INGEST_SEQUENCE_METADATA_MESSAGE);
        }
        const journalRow = this.#sqlite
            .prepare(
                `SELECT MAX(seq) AS seq
                 FROM rcs_ingest_log
                 WHERE typeof(seq) = 'integer'
                   AND seq >= 1
                   AND seq <= ?`
            )
            .get(Number.MAX_SAFE_INTEGER) as { seq: unknown } | undefined;
        const journalHead = projectPersistedRcsIngestSequence(journalRow?.seq) ?? 0;
        return Math.max(metadataHead, journalHead);
    }

    /**
     * Record that we learned something about `msgId`, returning its new seq.
     *
     * MOVES an already-journalled message to the head rather than duplicating it: a status change
     * (sent → delivered → read) is new information a client still needs, and `seq` is UNIQUE so a
     * message can only occupy one slot. Callers gate this on the upsert actually reporting
     * `isNew || changed`, so a re-delivered duplicate — the common case, since socket and FCM both
     * carry the same message — does not churn the journal or drag old rows to the head.
     */
    bumpIngestSeq(msgId: string): number {
        const admittedMsgId = classifyRcsMessageId(msgId);
        if (!admittedMsgId) throw new Error(INVALID_RCS_INGEST_JOURNAL_MESSAGE);
        return this.#sqlite.transaction(() => {
            const current = this.currentSeq();
            if (current === Number.MAX_SAFE_INTEGER) {
                throw new RangeError("RCS ingest sequence exhausted");
            }
            const next = current + 1;
            this.#sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seq', ?)").run(String(next));
            this.#sqlite
                .prepare(
                    `INSERT INTO rcs_ingest_log (msg_id, seq) VALUES (?, ?)
                     ON CONFLICT(msg_id) DO UPDATE SET seq = excluded.seq`
                )
                .run(admittedMsgId, next);
            return next;
        })();
    }

    /**
     * Message ids learned after `seq`, oldest-first, at most `limit`. The ordering is by `seq`,
     * not by timestamp — the point of the journal is "the order this server learned things",
     * which is the only order a resumable cursor can rely on.
     */
    listIngestedSince(seq: number, limit = 500): { msgId: string; seq: number }[] {
        const cursor = nonnegativeSafeInteger(seq, "seq");
        const pageLimit = nonnegativeSafeInteger(limit, "limit");
        const rows = this.#sqlite
            .prepare(
                `SELECT log.msg_id AS msgId, log.seq AS seq, message.conv_id AS convId
                 FROM rcs_ingest_log AS log
                 INNER JOIN rcs_messages AS message ON message.id = log.msg_id
                 WHERE log.seq > ?
                   AND typeof(log.seq) = 'integer'
                   AND log.seq >= 1
                   AND log.seq <= 9007199254740991
                   AND typeof(log.msg_id) = 'text'
                   AND log.msg_id <> ''
                   AND typeof(message.id) = 'text'
                   AND message.id <> ''
                   AND typeof(message.conv_id) = 'text'
                   AND message.conv_id <> ''
                 ORDER BY log.seq ASC
                 LIMIT ?`
            )
            .all(cursor, pageLimit) as { msgId: unknown; seq: unknown; convId: unknown }[];
        const admitted: { msgId: string; seq: number }[] = [];
        for (const row of rows) {
            const identity = classifyRcsMessageIdentity(row.msgId, row.convId);
            const admittedSeq = projectPersistedRcsIngestSequence(row.seq);
            if (identity && admittedSeq !== undefined) {
                admitted.push({ msgId: identity.messageID, seq: admittedSeq });
            }
        }
        return admitted;
    }

    // ---- forward currency: per-conversation watermarks ----

    getSyncState(convId: string): RcsSyncState | undefined {
        const admittedConvId = classifyRcsConversationIdentity(convId);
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
        const admittedConvId = classifyRcsConversationIdentity(convId);
        const admittedTimestamp: unknown = tsMs;
        const admittedPhoneId: unknown = phoneId;
        if (
            !admittedConvId ||
            !isAdmittedRcsMessageTimestamp(admittedTimestamp) ||
            !isBoundedRcsPhoneId(admittedPhoneId)
        ) {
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
        const admittedConvId = classifyRcsConversationIdentity(convId);
        const admittedLatestMessageId: unknown = latestMessageId;
        const admittedTimestamp: unknown = convTsMs;
        const admittedPhoneId: unknown = phoneId;
        if (
            !admittedConvId ||
            typeof admittedLatestMessageId !== "string" ||
            !isAdmittedRcsConversationTimestamp(admittedTimestamp) ||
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
    recordSweep(
        convId: string,
        result: {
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
    ): void {
        const row = classifyRcsSweepWrite(convId, result);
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
     * whose text the page omits would be blanked. So two guards, and only two:
     *
     *   - status (and its raw twin, which must stay consistent with it) only ever advances, by
     *     {@link statusRank};
     *   - non-empty stored text is never replaced by empty incoming text.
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
        const classified = classifyMessageForPersistence(msg);
        if (!classified) throw new Error(INVALID_MESSAGE_SNAPSHOT_MESSAGE);
        msg = classified;
        const existing = this.#db
            .select({
                status: rcsMessagesTable.status,
                statusRaw: rcsMessagesTable.statusRaw,
                text: rcsMessagesTable.text,
                tsMs: rcsMessagesTable.tsMs,
                sender: rcsMessagesTable.sender,
                senderIsMe: rcsMessagesTable.senderIsMe,
                senderIsMeStorageClass: sql<string>`typeof(${rcsMessagesTable.senderIsMe})`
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
        const existingText = projectPersistedRcsMessageText(existing.text);
        if (!msg.text && existingText) guarded.text = existingText;
        const existingSender = classifyRcsMessageSender(existing.sender);
        // EVERY field a stale page can degrade, not just the two obvious ones. A sweep page is a
        // re-read of history, and a partial row (missing timestamp, blank sender) would otherwise
        // overwrite good data — a timestamp of 0 in particular re-sorts the message to 1970 and
        // silently moves it in the conversation, which reads as data loss to the user.
        if (!msg.timestampMs && isAdmittedRcsMessageTimestamp(existing.tsMs) && existing.tsMs > 0)
            guarded.timestampMs = existing.tsMs;
        if (!msg.sender && existingSender) guarded.sender = existingSender;
        // senderIsMe false is indistinguishable from "absent" on the wire, so only ever let it
        // move false -> true; a from-me message misattributed as incoming changes who a bubble
        // belongs to.
        if (
            !msg.senderIsMe &&
            existing.senderIsMeStorageClass === "integer" &&
            projectRcsMessageDirection(existing.senderIsMe) === true
        ) {
            guarded.senderIsMe = true;
        }
        return this.#upsertClassifiedMessage(guarded);
    }

    /**
     * Reset every watermark to 0 and drop send ownership from other phone epochs. Used when
     * `/status` reports a different `phoneID` than the one the watermarks were recorded under. A
     * new pairing means a new message-id space, so old cursors and correlations are not comparable.
     */
    resetWatermarksForPhone(phoneId: string): void {
        const admittedPhoneId: unknown = phoneId;
        if (!isBoundedRcsPhoneId(admittedPhoneId) || admittedPhoneId.length === 0) {
            throw new Error(INVALID_RCS_PHONE_EPOCH_RESET_MESSAGE);
        }
        this.#sqlite.transaction(() => {
            this.#sqlite
                .prepare(
                    `UPDATE rcs_sync_state SET
                        phone_id       = ?,
                        hw_msg_id      = 0,
                        hw_ts_ms       = 0,
                        swept_at       = 0,
                        deep_swept_at  = 0,
                        attempts       = 0,
                        next_attempt_at = 0,
                        outcome        = '',
                        last_error     = NULL,
                        gap_cursor     = NULL`
                )
                .run(admittedPhoneId);
            this.#sqlite
                .prepare(
                    `UPDATE rcs_messages
                     SET outbound_correlation = NULL, outbound_correlation_phone_id = NULL
                     WHERE outbound_correlation IS NOT NULL
                       AND (outbound_correlation_phone_id IS NULL OR outbound_correlation_phone_id <> ?)`
                )
                .run(admittedPhoneId);
        })();
    }

    /** The handle opens eagerly for composition; supervision still verifies it before listeners start. */
    start(): void {
        if (this.#closed || !this.#sqlite.open) throw new Error("RCS cache database is closed");
        this.#owner.verify();
    }

    /** Report retained handle ownership only; schema/security verification remains startup work. */
    health(): HealthStatus {
        const open = !this.#closed && this.#sqlite.open;
        return open
            ? {
                  ok: true,
                  detail: "RCS cache database is open",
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
    const conversationID = classifyRcsConversationIdentity(row.id);
    if (!conversationID) return undefined;
    if (!isAdmittedRcsConversationTimestamp(row.lastTsMs)) return undefined;
    const lastMessageTimestampMs = row.lastTsMs;
    const conversationType = classifyRcsConversationType(row.type);
    if (conversationType === undefined) return undefined;
    const isGroup = projectPersistedRcsConversationFlag(row.isGroup);
    if (isGroup === undefined) return undefined;
    const unread = projectPersistedRcsConversationFlag(row.unread);
    if (unread === undefined) return undefined;
    const name = projectPersistedRcsConversationText(row.name);
    if (name === undefined) return undefined;
    const lastMessageSnippet = projectPersistedRcsConversationText(row.snippet);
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
    if (!isAdmittedRcsMessageTimestamp(row.tsMs)) return undefined;
    const messageType = classifyRcsMessageType(row.type);
    if (!messageType) return undefined;
    const text = projectPersistedRcsMessageText(row.text);
    if (text === undefined) return undefined;
    const sender = classifyRcsMessageSender(row.sender);
    if (sender === undefined) return undefined;
    const statusPair = classifyRcsMessageStatusPair(row.status, row.statusRaw === null ? "" : row.statusRaw);
    if (!statusPair) return undefined;
    const senderIsMe = projectRcsMessageDirection(row.senderIsMe);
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

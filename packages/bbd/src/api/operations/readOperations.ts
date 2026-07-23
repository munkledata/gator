import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import { NotFoundError } from "../execute";
import type { ChatReader } from "../../data/imessage/ChatReader";
import type { HandleReader } from "../../data/imessage/HandleReader";
import type { AttachmentReader } from "../../data/imessage/AttachmentReader";
import type { MessageReader } from "../../data/imessage/MessageReader";
import type { DeletedMessageReader } from "../../data/imessage/DeletedMessageReader";
import { appleDateToUnixMs, unixMsToAppleNanos } from "../../data/imessage/appleConstants";
import { serializeChat, type ChatExtra } from "../../serialize/chatSerializer";
import { serializeMessage, type MessageExtra } from "../../serialize/messageSerializer";
import { serializeHandle } from "../../serialize/handleSerializer";
import { serializeAttachment, type AttachmentDimensions } from "../../serialize/attachmentSerializer";
import type { AttachmentDimensionService } from "../../data/imessage/attachmentDimensions";
import type { ChatV1, MessageDeletedV1 } from "@bluebubbles/protocol";
import type { RcsSidecarConversation, RcsSidecarMessage } from "../../rcs/rcsTypes";
import { mapRcsConversationToChat, mapRcsMessageToMessageV1, rcsHandle } from "../../rcs/rcsMapping";

const Pagination = {
    limit: z.coerce.number().int().min(1).max(1000).optional(),
    offset: z.coerce.number().int().min(0).optional()
};

// `with` selects optional hydration the app requests for inbox rows, e.g.
// ["participants", "lastMessage"]. Accepted leniently — unknown entries are ignored
// by the handler, so it's forward-compatible with future hydration kinds.
const GetChatsInput = z.object({ with: z.array(z.string()).optional(), ...Pagination });
// `with` here is the app's comma-string query param (e.g.
// "chats,chats.participants,attachments,attributedBody,..."); an array is also tolerated.
// Normalized to a Set by {@link wantSet}; only the `attachments` token is acted on, the
// rest are ignored, so it's forward-compatible with future hydration kinds.
const GetChatMessagesInput = z.object({
    guid: z.string().min(1),
    with: z.union([z.string(), z.array(z.string())]).optional(),
    ...Pagination
});
const GetHandlesInput = z.object({ ...Pagination });
const GetAttachmentsInput = z.object({ guid: z.string().min(1) });

// Global incremental message query (app wake/reconnect sync). The app pages every
// message after a global cursor, oldest-first, to update its DB. `limit` is clamped to a
// sane max so a hostile/huge value can't pull the whole table in one shot. `afterRowId`
// is the preferred cursor; `after`/`afterTimestamp` are the Unix-ms fallback (the app
// sends `after`, alias `afterTimestamp` is also accepted). `with` mirrors the chat-
// messages param (comma-string or array → Set via wantSet); `sort` is accepted and
// ignored (the query is always oldest-first, which is what the app requests with 'ASC').
const QUERY_MESSAGES_MAX_LIMIT = 1000;
const QueryMessagesInput = z.object({
    limit: z.coerce.number().int().min(1).optional(),
    afterRowId: z.coerce.number().int().min(0).optional(),
    after: z.coerce.number().int().min(0).optional(),
    afterTimestamp: z.coerce.number().int().min(0).optional(),
    with: z.union([z.string(), z.array(z.string())]).optional(),
    sort: z.string().optional()
});

// Deletion catch-up sync (R1). A `message-deleted` event that fires while the app is dead or
// locked is otherwise lost forever — the FCM locked path never touches the app DB, and no other
// sync surface signals deletions. The app calls this on boot/reconnect with its Unix-ms deletion
// watermark; we replay every Recently-Deleted row whose `delete_date` is strictly past it.
// One page is capped at DELETED_MESSAGES_MAX rows, oldest-first — a client with more pending
// simply advances its watermark to the page's max `dateDeleted` and calls again.
const DELETED_MESSAGES_MAX = 500;
const GetDeletedMessagesInput = z.object({
    /**
     * Unix-ms watermark: return deletions strictly after this. 0 = everything the Mac still
     * has. Deliberately NOT `.int()`: `dateDeleted` on the wire is Apple nanos ÷ 1e6 and can be
     * fractional, and a client echoing it back verbatim must not be rejected. The handler floors
     * it, which only loosens the filter (boundary rows re-emit; nothing is ever skipped).
     */
    after: z.coerce.number().finite().min(0)
});

const SEARCH_MESSAGES_DEFAULT_LIMIT = 100;
// Distinct from the sync cursor (query-messages): a real filtered search over chat.db. All
// filters optional; no filters = most-recent messages, bounded by limit.
const SearchMessagesInput = z.object({
    text: z.string().optional(),
    chatGuid: z.string().optional(),
    /** Unix ms bounds. */
    before: z.coerce.number().int().min(0).optional(),
    after: z.coerce.number().int().min(0).optional(),
    fromMe: z.boolean().optional(),
    limit: z.coerce.number().int().min(1).max(QUERY_MESSAGES_MAX_LIMIT).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    sort: z.enum(["asc", "desc"]).optional(),
    with: z.union([z.string(), z.array(z.string())]).optional()
});

/**
 * The narrow read surface the RCS merge needs from {@link RcsCacheStore} (Prompt 5) — kept
 * to just these three methods so it stays trivially fakeable in the unit tests.
 */
export interface RcsReadStore {
    listConversations(): RcsSidecarConversation[];
    getConversation(id: string): RcsSidecarConversation | undefined;
    listMessages(convId: string, limit?: number): RcsSidecarMessage[];
}

export interface ReadOperationDeps {
    chatReader: ChatReader;
    handleReader: HandleReader;
    attachmentReader: AttachmentReader;
    messageReader: MessageReader;
    /**
     * Deletion catch-up reader (R1). Optional: when absent — or when the reader is disabled
     * because this macOS lacks the Recently-Deleted table — `get-deleted-messages` returns an
     * empty list rather than erroring (invariant 5: readers degrade, never throw). Clients
     * should gate calls on the `supports_message_deleted` capability.
     */
    deletedMessageReader?: DeletedMessageReader;
    /**
     * The RCS read cache (Prompt 6). When absent OR {@link ReadOperationDeps.rcsEnabled}
     * returns false, RCS is ENTIRELY inert — every response is byte-identical to the
     * chat.db-only path (the frozen-contract no-regression guarantee).
     */
    rcsCacheStore?: RcsReadStore;
    /** Live `rcsEnabled` config gate. RCS rows are merged/served only when this returns true. */
    rcsEnabled?: () => boolean;
    /**
     * Fills image attachment pixel dimensions (height/width) from the file bytes. Optional: when
     * absent, attachments serialize with null dimensions — byte-identical to before (every existing
     * test that builds these deps without it keeps passing).
     */
    attachmentDimensions?: AttachmentDimensionService;
}

/** BlueBubbles chat-guid prefix minted for RCS conversations (`RCS;-;<conversationID>`). */
const RCS_GUID_PREFIX = "RCS;-;";

/** True only when a cache is wired AND the live `rcsEnabled` gate is on. */
function rcsIsActive(deps: ReadOperationDeps): boolean {
    return deps.rcsCacheStore != null && (deps.rcsEnabled?.() ?? false);
}

/**
 * Serialize a page of chat.db rows with the requested `with` hydration — the EXACT original
 * `get-chats` logic, extracted verbatim so the RCS-merge branch reuses it (and the no-RCS
 * path stays byte-identical). Absent hydration → bare `serializeChat`.
 */
function serializeChatPage(chats: Record<string, unknown>[], want: Set<string>, deps: ReadOperationDeps): ChatV1[] {
    if (want.size === 0) return chats.map(row => serializeChat(row));
    const rowIds = chats.map(c => Number(c["ROWID"]));
    const participants = want.has("participants") ? deps.chatReader.getParticipants(rowIds) : undefined;
    const lastMessages = want.has("lastMessage") ? deps.chatReader.getLastMessages(rowIds) : undefined;
    return chats.map(row => {
        const rowId = Number(row["ROWID"]);
        const extra: ChatExtra = {};
        if (participants) extra.participants = participants.get(rowId) ?? [];
        if (lastMessages) extra.lastMessage = lastMessages.get(rowId);
        return serializeChat(row, extra);
    });
}

/**
 * Map one cached RCS conversation → `ChatV1`, honoring the same `with` tokens `get-chats`
 * acts on: `participants` hydrates the participant handles, `lastMessage` attaches the
 * newest cached message (mapped to `MessageV1`) — matching the iMessage hydration shape.
 * `want` tokens are matched case-sensitively for get-chats (`participants`/`lastMessage`)
 * and lower-cased for get-chat (`participants`/`lastmessage`); pass whichever the caller uses.
 */
function serializeRcsChat(conv: RcsSidecarConversation, store: RcsReadStore, wantParticipants: boolean, wantLastMessage: boolean): ChatV1 {
    const chat = mapRcsConversationToChat(conv, { withParticipants: wantParticipants });
    if (wantLastMessage) {
        const recent = store.listMessages(conv.conversationID, 1); // oldest→newest, so the newest is last
        const last = recent.length > 0 ? recent[recent.length - 1] : undefined;
        chat.lastMessage = last ? mapRcsMessageToMessageV1(last) : null;
    }
    return chat;
}

/**
 * Normalize the chat-messages `with` param (a comma-string from the app, or an array)
 * into a Set of trimmed, non-empty tokens. Unknown tokens are kept but ignored by the
 * handler. Absent input yields an empty Set (no hydration).
 */
function wantSet(value: string | string[] | undefined): Set<string> {
    if (value === undefined) return new Set();
    const tokens = Array.isArray(value) ? value : value.split(",");
    return new Set(tokens.map(t => t.trim()).filter(t => t.length > 0));
}

/**
 * Compute image pixel dimensions for a page's batched attachments (keyed by message guid),
 * returning a GUID → dimensions map to thread into serializeMessage. Undefined when there are no
 * attachments or no dimension service is wired — callers then stay byte-identical to before.
 */
async function resolveDimensions(
    deps: ReadOperationDeps,
    attsByGuid: Map<string, Record<string, unknown>[]> | undefined
): Promise<Map<string, AttachmentDimensions> | undefined> {
    if (!attsByGuid || !deps.attachmentDimensions) return undefined;
    const allRows = [...attsByGuid.values()].flat();
    return deps.attachmentDimensions.dimensionsFor(allRows);
}

/**
 * Migrated chat/message read operations — the legacy `get-chats` and
 * `get-chat-messages` socket/REST handlers, now defined once on the Phase 4 layer
 * and served on both transports. Rows come from the read-only chat.db reader and go
 * through the wire-compatible serializers. Adding the rest of the ~37 legacy
 * handlers is the same shape: read -> serialize -> defineOperation.
 */
export function buildReadOperations(deps: ReadOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "get-chats",
            method: "POST",
            path: "/api/v1/chat/query",
            auth: true,
            input: GetChatsInput,
            summary: "List chats",
            handler: (_ctx, input) => {
                const want = new Set(input.with ?? []);

                // No RCS (disabled or unwired) → the original path, byte-identical to before.
                if (!rcsIsActive(deps)) {
                    return {
                        chats: serializeChatPage(
                            deps.chatReader.getChats({ limit: input.limit, offset: input.offset }),
                            want,
                            deps
                        )
                    };
                }

                // RCS active: merge cached RCS conversations (most-recent-first) AHEAD of the
                // chat.db list (ROWID-desc — the reader's native order) and apply the op's
                // limit/offset over the COMBINED list. The chat.db page is fetched with the
                // FRONT window (offset 0, limit = offset+limit) so slicing [offset, offset+limit]
                // over `[...rcs, ...imessage]` reproduces the EXACT page the no-RCS path returns
                // when the RCS store is empty (byte-identical; asserted in the regression test).
                const reqOffset = input.offset ?? 0;
                const window = input.limit != null ? reqOffset + input.limit : undefined;
                const imChats = serializeChatPage(deps.chatReader.getChats({ limit: window, offset: 0 }), want, deps);
                const wantParticipants = want.has("participants");
                const wantLastMessage = want.has("lastMessage");
                const rcsChats = deps
                    .rcsCacheStore!.listConversations()
                    .map(conv => serializeRcsChat(conv, deps.rcsCacheStore!, wantParticipants, wantLastMessage));
                return { chats: [...rcsChats, ...imChats].slice(reqOffset, window) };
            }
        }),
        defineOperation({
            name: "get-chat",
            method: "GET",
            path: "/api/v1/chat/:guid",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                with: z.union([z.string(), z.array(z.string())]).optional()
            }),
            summary: "Get a single chat by guid (optionally with participants / lastMessage)",
            handler: (_ctx, input) => {
                // RCS guid (`RCS;-;<id>`) served from the cache when the bridge is active. When
                // disabled the guid falls through to chat.db → NotFoundError (same as today).
                if (rcsIsActive(deps) && input.guid.startsWith(RCS_GUID_PREFIX)) {
                    const convId = input.guid.slice(RCS_GUID_PREFIX.length);
                    const conv = deps.rcsCacheStore!.getConversation(convId);
                    if (!conv) throw new NotFoundError(`no chat with guid ${input.guid}`);
                    const want = new Set([...wantSet(input.with)].map(t => t.toLowerCase()));
                    // Single-chat reads always carry participants (mirrors withParticipters:true
                    // in the plan); lastMessage is opt-in via the app's lowercased `lastmessage`.
                    return {
                        chat: serializeRcsChat(conv, deps.rcsCacheStore!, true, want.has("lastmessage"))
                    };
                }

                const row = deps.chatReader.getChatByGuid(input.guid);
                if (!row) throw new NotFoundError(`no chat with guid ${input.guid}`);
                // Tokens are lowercased so the app's "lastmessage" matches getLastMessages.
                const want = new Set([...wantSet(input.with)].map(t => t.toLowerCase()));
                const rowId = Number(row["ROWID"]);
                const extra: ChatExtra = {};
                if (want.has("participants")) {
                    extra.participants = deps.chatReader.getParticipants([rowId]).get(rowId) ?? [];
                }
                if (want.has("lastmessage")) {
                    extra.lastMessage = deps.chatReader.getLastMessages([rowId]).get(rowId);
                }
                return { chat: serializeChat(row, extra) };
            }
        }),
        defineOperation({
            name: "get-chat-messages",
            method: "GET",
            path: "/api/v1/chat/:guid/message",
            auth: true,
            input: GetChatMessagesInput,
            summary: "Messages in a chat (newest first)",
            handler: async (_ctx, input) => {
                // RCS chat (`RCS;-;<id>`) served from the cache. `listMessages` returns
                // oldest→newest; we reverse to honor the op's newest-first contract and apply
                // limit/offset over that reversed window. The mapped `MessageV1` always carries
                // its attachments + sender handle, so the `with` param is a no-op here (the app
                // gets media/sender regardless — a superset of what `with` would opt into).
                if (rcsIsActive(deps) && input.guid.startsWith(RCS_GUID_PREFIX)) {
                    const convId = input.guid.slice(RCS_GUID_PREFIX.length);
                    const off = input.offset ?? 0;
                    const window = input.limit != null ? off + input.limit : undefined;
                    const rows = deps.rcsCacheStore!.listMessages(convId, window);
                    const newestFirst = rows.slice().reverse();
                    return { messages: newestFirst.slice(off, window).map(m => mapRcsMessageToMessageV1(m)) };
                }

                const messages = deps.chatReader.getChatMessages({
                    chatGuid: input.guid,
                    limit: input.limit,
                    offset: input.offset
                });

                const want = wantSet(input.with);
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");
                // No hydration requested → byte-identical to before (bare serializeMessage).
                if (!wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                // Batch-fetch the page's sender handles (so a group message carries its sender —
                // matches query-messages; without this the app's chat-open backfill stores a null
                // handle and renders every sender as an unknown "?" avatar).
                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(
                            messages
                                .map(row => Number(row["handle_id"]))
                                .filter(id => Number.isFinite(id) && id > 0)
                        )
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }
                // Batch-fetch this page's attachments in one query, keyed by message guid.
                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);
                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineOperation({
            name: "query-messages",
            method: "POST",
            path: "/api/v1/message/query",
            auth: true,
            input: QueryMessagesInput,
            summary: "Global incremental message query (oldest-first, after a cursor)",
            // DELIBERATELY NOT merged with RCS. This is the app's incremental-sync cursor
            // endpoint: it pages the chat.db message table by `afterRowId` (a chat.db ROWID) or
            // the Cocoa-epoch timestamp, and the app advances its global cursor by
            // MAX(originalROWID) of each page. RCS rows have `originalROWID: null` (no chat.db
            // ROWID) and live in a separate cache keyed by string IDs — interleaving them would
            // either need a synthetic ROWID that collides with real chat.db ROWIDs (corrupting
            // the app's cursor) or timestamp-only paging that risks re-delivery/skips. RCS chats
            // are instead served through get-chats + get-chat-messages, and realtime RCS delivery
            // already rides the socket/FCM fanout (Prompt 5). So this handler stays byte-identical.
            handler: async (_ctx, input) => {
                const limit = Math.min(input.limit ?? QUERY_MESSAGES_MAX_LIMIT, QUERY_MESSAGES_MAX_LIMIT);
                // ROWID cursor preferred; fall back to the app's Unix-ms cursor (either key).
                const afterTimestamp = input.after ?? input.afterTimestamp;
                const messages = deps.messageReader.queryAfter({
                    afterRowId: input.afterRowId,
                    afterTimestamp,
                    limit
                });

                const want = wantSet(input.with);
                const wantChats = want.has("chats");
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");

                // No hydration requested → byte-identical bare serializeMessage per row.
                if (!wantChats && !wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                // Batch-fetch only what's asked for, for this page, keyed for re-attachment.
                const rowIds = messages.map(row => Number(row["ROWID"]));
                const chatsByMsg = wantChats ? deps.chatReader.getChatsForMessages(rowIds) : undefined;

                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(
                            messages
                                .map(row => Number(row["handle_id"]))
                                .filter(id => Number.isFinite(id) && id > 0)
                        )
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }

                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);

                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (chatsByMsg) extra.chats = chatsByMsg.get(Number(row["ROWID"])) ?? [];
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineOperation({
            name: "search-messages",
            method: "POST",
            path: "/api/v1/message/search",
            auth: true,
            input: SearchMessagesInput,
            summary: "Search messages by text / chat / sender / time (newest-first)",
            handler: async (_ctx, input) => {
                const limit = Math.min(input.limit ?? SEARCH_MESSAGES_DEFAULT_LIMIT, QUERY_MESSAGES_MAX_LIMIT);
                const messages = deps.messageReader.search({
                    text: input.text,
                    chatGuid: input.chatGuid,
                    before: input.before,
                    after: input.after,
                    fromMe: input.fromMe,
                    limit,
                    offset: input.offset,
                    sort: input.sort
                });

                const want = wantSet(input.with);
                const wantChats = want.has("chats");
                const wantHandle = want.has("handle");
                const wantAttachments = want.has("attachments") || want.has("attachment");
                if (!wantChats && !wantHandle && !wantAttachments) {
                    return { messages: messages.map(row => serializeMessage(row)) };
                }

                const rowIds = messages.map(row => Number(row["ROWID"]));
                const chatsByMsg = wantChats ? deps.chatReader.getChatsForMessages(rowIds) : undefined;
                let handlesByRowId: Map<number, Record<string, unknown>> | undefined;
                if (wantHandle) {
                    const handleIds = [
                        ...new Set(messages.map(row => Number(row["handle_id"])).filter(id => Number.isFinite(id) && id > 0))
                    ];
                    handlesByRowId = deps.handleReader.getHandlesByRowIds(handleIds);
                }
                const attsByGuid = wantAttachments
                    ? deps.attachmentReader.getMessageAttachmentsBatch(messages.map(row => String(row["guid"])))
                    : undefined;
                const attDims = await resolveDimensions(deps, attsByGuid);

                return {
                    messages: messages.map(row => {
                        const extra: MessageExtra = {};
                        if (chatsByMsg) extra.chats = chatsByMsg.get(Number(row["ROWID"])) ?? [];
                        if (handlesByRowId) extra.handle = handlesByRowId.get(Number(row["handle_id"])) ?? null;
                        if (attsByGuid) extra.attachments = attsByGuid.get(String(row["guid"])) ?? [];
                        if (attDims) extra.attachmentDimensions = attDims;
                        return serializeMessage(row, extra);
                    })
                };
            }
        }),
        defineOperation({
            name: "get-deleted-messages",
            method: "GET",
            path: "/api/v1/message/deleted",
            auth: true,
            input: GetDeletedMessagesInput,
            summary: "Deletions since a Unix-ms watermark (catch-up sync for missed message-deleted events)",
            // Same wire DTO as the `message-deleted` event (MessageDeletedV1), so the app applies
            // both through one code path. Watermark semantics: `after` is the max `dateDeleted` the
            // client has already applied. It's floored to a whole ms before the ms→nanos conversion,
            // so the effective mark is always ≤ the true delete_date and `>` can never skip a later
            // deletion. The cost is bounded: rows within the watermark's ms re-emit on the next
            // call — harmless, since re-tombstoning is idempotent app-side.
            handler: (_ctx, input) => {
                const reader = deps.deletedMessageReader;
                if (!reader || !reader.enabled) return { deleted: [] };
                const afterNanos = unixMsToAppleNanos(Math.floor(input.after));
                const { rows } = reader.readAfterMark(afterNanos, DELETED_MESSAGES_MAX);
                const deleted: MessageDeletedV1[] = rows.map(r => ({
                    guid: r.guid,
                    chatGuid: r.chatGuid,
                    dateDeleted: appleDateToUnixMs(r.deleteDate, "nanoseconds")
                }));
                return { deleted };
            }
        }),
        defineOperation({
            name: "get-handles",
            method: "POST",
            path: "/api/v1/handle/query",
            auth: true,
            input: GetHandlesInput,
            summary: "List handles (addresses)",
            handler: (_ctx, input) => {
                // No RCS → original path, byte-identical.
                if (!rcsIsActive(deps)) {
                    return {
                        handles: deps.handleReader
                            .getHandles({ limit: input.limit, offset: input.offset })
                            .map(serializeHandle)
                    };
                }
                // RCS active: append RCS participant addresses as HandleV1{service:"RCS"},
                // deduped against the iMessage handles by address, honoring limit/offset over the
                // combined list (same front-window trick as get-chats → byte-identical when the
                // RCS store is empty). TODO: dedup is against the fetched page only; a shared
                // address that lives outside the requested window could double — harmless here
                // because the app fetches all handles in one large-limit call.
                const reqOffset = input.offset ?? 0;
                const window = input.limit != null ? reqOffset + input.limit : undefined;
                const imHandles = deps.handleReader.getHandles({ limit: window, offset: 0 }).map(serializeHandle);
                const seen = new Set(imHandles.map(h => h.address));
                const rcsAddrs = new Set<string>();
                for (const conv of deps.rcsCacheStore!.listConversations()) {
                    for (const addr of conv.participants) if (addr) rcsAddrs.add(addr);
                }
                const rcsHandles = [...rcsAddrs].filter(a => !seen.has(a)).map(rcsHandle);
                return { handles: [...imHandles, ...rcsHandles].slice(reqOffset, window) };
            }
        }),
        defineOperation({
            name: "get-message-attachments",
            method: "GET",
            path: "/api/v1/message/:guid/attachment",
            auth: true,
            input: GetAttachmentsInput,
            summary: "Attachment metadata for a message",
            handler: async (_ctx, input) => {
                const rows = deps.attachmentReader.getMessageAttachments(input.guid);
                const dims = deps.attachmentDimensions ? await deps.attachmentDimensions.dimensionsFor(rows) : undefined;
                return { attachments: rows.map(row => serializeAttachment(row, dims?.get(String(row["guid"])))) };
            }
        })
    ];
}

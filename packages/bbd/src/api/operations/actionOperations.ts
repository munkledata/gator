import { z } from "zod";
import type { ContactCardV1 } from "@bluebubbles/protocol";
import { defineOperation, type Operation } from "../Operation";
import { BridgeUnavailableError, NotFoundError } from "../execute";
import type { MessageSender, MultipartPart, SendResult } from "../../messaging/MessageSender";
import type { IdempotencyCache } from "../../messaging/IdempotencyCache";
import { buildVCard, contactFileName } from "../../messaging/vcard";
import { serializeChat } from "../../serialize/chatSerializer";
import { isRetryableRcsSendError, rcsSendErrorCode, type RcsSender } from "../../rcs/RcsSender";
import type { RcsSidecarConversation } from "../../rcs/rcsTypes";
import { isRcsChatGuid, rcsConversationIdFromGuid, mapRcsConversationToChat } from "../../rcs/rcsMapping";
import { resolveOutboundReaction } from "../../rcs/rcsReactions";

/** The `rcs-` message-guid prefix (mints in rcsMapping.rcsMessageGuid); stripped to the sidecar id. */
const RCS_MSG_GUID_PREFIX = "rcs-";

/** Minimal extension → MIME map for RCS media send (the sidecar requires a non-empty mimeType). */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    heic: "image/heic",
    mp4: "video/mp4",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    "3gp": "video/3gpp",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    caf: "audio/x-caf",
    amr: "audio/amr",
    pdf: "application/pdf",
    txt: "text/plain",
    vcf: "text/vcard"
};

/** Best-effort MIME from a file name; falls back to a generic binary type the sidecar accepts. */
function mimeFromName(name: string): string {
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
    return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * The slice of {@link ChatReader} the group-management ops need to read an updated chat
 * back. A narrow interface (not the concrete class) so it's trivially fakeable in tests;
 * `ChatReader` satisfies it structurally.
 */
export interface ChatBackReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
}

/** The narrow cache slice `new-chat` needs to persist a freshly created RCS conversation. */
export interface RcsChatCache {
    upsertConversation(conv: RcsSidecarConversation): void;
}

export interface ActionOperationDeps {
    sender: MessageSender;
    /** Read-only chat.db reader — used to return the updated chat after a group mutation. */
    chatReader: ChatBackReader;
    /**
     * The RCS outbound router. When present AND {@link rcsEnabled} returns true, `send-message`,
     * `mark-chat-read`, `start/stop-typing` on an `RCS;-;` guid — and `new-chat` with
     * `service: "RCS"` — go through the sidecar instead of the iMessage {@link MessageSender}.
     * Absent (or disabled) → every op behaves exactly as before (zero iMessage-send regression).
     */
    rcsSender?: RcsSender;
    /** Cache written when `new-chat` creates an RCS conversation, so the read path sees it. */
    rcsCache?: RcsChatCache;
    /** Live `rcsEnabled` gate — the master switch for all RCS routing below. */
    rcsEnabled?: () => boolean;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Enables the immediate-ack path in `send-attachment` (mirrors the streamed
     * upload route): reply the moment the send is dispatched, relay in the background, and surface a
     * send-phase failure asynchronously instead of holding the request open. Optional — when absent
     * (or no tempGuid) `send-attachment` stays synchronous so a failure still 500s.
     */
    onRcsSendError?: (tempGuid: string, chatGuid: string, errorCode: number, retryable?: boolean) => void;
    /**
     * Dedup cache for outbound sends, keyed by the client `tempGuid`. When present, a retried
     * `send-message`/`send-attachment` carrying a tempGuid the server has already handled replays
     * the first ack instead of sending the message twice. Optional — absent (or a request with no
     * tempGuid) behaves exactly as before (no dedup).
     */
    idempotency?: IdempotencyCache<SendResult>;
    /**
     * Live "is the sidecar CHILD PROCESS up" probe (`RcsSidecarService.isRunning`). The send
     * paths check it before dialing the sidecar so a send during a supervisor restart window
     * fails FAST with a typed {@link BridgeUnavailableError} (→ 503 retryable) instead of an
     * ECONNREFUSED "fetch failed" 500. Optional — absent skips the pre-flight (tests, or a
     * dev wiring without the supervisor); the transport-level wrap in RcsSender still catches
     * the refusal, just with a less specific message.
     */
    rcsReady?: () => boolean;
}

/**
 * Wrap a send handler body so a retried request with the same `tempGuid` replays the first ack
 * rather than sending twice. No tempGuid (or no cache wired) → run the body directly, unchanged.
 */
function withIdempotency(
    deps: ActionOperationDeps,
    tempGuid: string | undefined,
    run: () => Promise<SendResult>
): Promise<SendResult> {
    return tempGuid && deps.idempotency ? deps.idempotency.run(tempGuid, run) : run();
}

/**
 * After a group mutation (rename / participant change) the helper only acks — no chat is
 * returned — so we read the chat back from chat.db with its participants and return
 * `{ chat }` (the shape the RN client's `SingleChat` schema accepts). chat.db lags the
 * action slightly, so this is best-effort; the app re-syncs to the authoritative state.
 */
function readChatBack(chatReader: ChatBackReader, guid: string): { chat: ReturnType<typeof serializeChat> } {
    const row = chatReader.getChatByGuid(guid);
    if (!row) throw new NotFoundError(`no chat with guid ${guid}`);
    const rowId = Number(row["ROWID"]);
    const participants = chatReader.getParticipants([rowId]).get(rowId) ?? [];
    return { chat: serializeChat(row, { participants }) };
}

/** A single mention range: `[start, start + length)` indices into the message `text` (UTF-16). */
export interface MentionRange {
    start: number;
    length: number;
    /** The mentioned handle's address (phone/email) — the helper renders it as an @mention. */
    address: string;
}

/**
 * Split `text` into the `send-multipart` parts that render @mentions. Mentions are sorted by
 * `start`, then the string is walked emitting a plain-text run for each non-mention gap and a
 * mention run (`mention: address`) for each range; empty gaps are skipped. Ranges are UTF-16
 * string indices into `text`. Pure — unit-tested in isolation.
 */
export function buildMentionParts(text: string, mentions: MentionRange[]): MultipartPart[] {
    const sorted = [...mentions].sort((a, b) => a.start - b.start);
    const parts: MultipartPart[] = [];
    let cursor = 0;
    for (const m of sorted) {
        // The plain-text gap before this mention (skip if the mention starts at/behind the cursor).
        if (m.start > cursor) {
            const gap = text.slice(cursor, m.start);
            if (gap.length > 0) parts.push({ partIndex: 0, text: gap });
        }
        parts.push({ partIndex: 0, text: text.slice(m.start, m.start + m.length), mention: m.address });
        cursor = Math.max(cursor, m.start + m.length);
    }
    // The trailing remainder after the last mention.
    if (cursor < text.length) parts.push({ partIndex: 0, text: text.slice(cursor) });
    return parts;
}

/**
 * The write/action operations — send, react, typing, mark-read, edit, unsend —
 * the legacy `actions.ts` / socket handlers, defined once on the Phase 4 layer and
 * routed through the {@link MessageSender} (Private API first, with the real GUID
 * ack; AppleScript fallback only for plain text). Fidelity actions error cleanly
 * when the helper isn't injected.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    // RCS routing is live only when the bridge is enabled AND a sender was injected. A guid-prefix
    // check on top of this decides per-request whether an action targets the sidecar vs iMessage.
    const rcsActive = (): boolean => Boolean(deps.rcsEnabled?.() && deps.rcsSender);
    const routesToRcs = (guid: string): boolean => rcsActive() && isRcsChatGuid(guid);
    // Fail FAST (typed 503, retryable) when the sidecar child is down/restarting — an RCS-routed
    // send can never fall through to iMessage, so without this it dialed a dead loopback socket
    // and surfaced an opaque ECONNREFUSED 500. Called at the top of every RCS send branch.
    const assertBridgeReady = (): void => {
        if (deps.rcsReady && !deps.rcsReady()) {
            throw new BridgeUnavailableError();
        }
    };

    /**
     * The core attachment-send body — the exact pipeline `send-attachment` runs (iMessage Private
     * API, or the RCS sidecar with its immediate-ack + async-failure path). Extracted so
     * `send-contact` can build a .vcf and ship it through the SAME machinery instead of duplicating
     * the send. The caller wraps this in {@link withIdempotency} by `tempGuid`.
     */
    const dispatchAttachment = async (att: {
        chatGuid: string;
        name: string;
        /** Base64-encoded file bytes. */
        data: string;
        isAudioMessage?: boolean;
        subject?: string;
        effectId?: string;
        selectedMessageGuid?: string;
        partIndex?: number;
        tempGuid?: string;
    }): Promise<SendResult> => {
        // RCS branch: base64 envelope → sidecar `POST /send-media` (UploadMedia + MediaContent).
        // Same async-correlation contract as send-message: ack the tmpID, the real id arrives
        // later on `/events`. `subject` doubles as the media caption (RCS has no subject line).
        if (routesToRcs(att.chatGuid)) {
            assertBridgeReady();
            const rcsSender = deps.rcsSender!;
            const convId = rcsConversationIdFromGuid(att.chatGuid);
            const mime = mimeFromName(att.name);

            // Immediate-ack when we have a tempGuid to correlate on AND a failure channel:
            // ack NOW, relay in the background, and report a send-phase failure async via
            // `message-send-error` (matched to the bubble by tempGuid). This keeps a slow
            // photo from holding the request open long enough to surface as a false
            // "connection refused" while the send actually completes. Mirrors the streamed
            // upload route (attachmentUploadRoutes.ts).
            if (att.tempGuid && deps.onRcsSendError) {
                const tempGuid = att.tempGuid;
                const onErr = deps.onRcsSendError;
                const chatGuid = att.chatGuid;
                void rcsSender
                    .sendMedia(convId, att.subject ?? "", att.name, mime, att.data, tempGuid)
                    .catch((err: unknown) => {
                        // The idempotency cache holds this send's synthetic success ack (minted at
                        // immediate-ack time) — evict it BEFORE reporting the failure, or the app's
                        // same-tempGuid retry replays the stale "success" instead of re-sending.
                        deps.idempotency?.evict(tempGuid);
                        // Send-phase failure: nothing reached Google, so a retry can't duplicate —
                        // mark transport/bridge-class failures retryable for the app's auto-retry.
                        onErr(tempGuid, chatGuid, rcsSendErrorCode(err), isRetryableRcsSendError(err));
                    });
                return { guid: tempGuid, viaPrivateApi: false };
            }

            // No tempGuid (or no failure channel): stay synchronous so a failure still 500s.
            const outcome = await rcsSender.sendMedia(
                convId,
                att.subject ?? "",
                att.name,
                mime,
                att.data,
                att.tempGuid
            );
            return { guid: outcome.tmpID, viaPrivateApi: false };
        }
        return deps.sender.sendAttachment({
            chatGuid: att.chatGuid,
            name: att.name,
            dataBase64: att.data,
            isAudioMessage: att.isAudioMessage,
            subject: att.subject,
            effectId: att.effectId,
            selectedMessageGuid: att.selectedMessageGuid,
            partIndex: att.partIndex,
            tempGuid: att.tempGuid
        });
    };

    return [
        defineOperation({
            name: "send-message",
            method: "POST",
            path: "/api/v1/message/text",
            auth: true,
            input: z.object({
                chatGuid: z.string().min(1),
                text: z.string().optional(),
                subject: z.string().optional(),
                effectId: z.string().optional(),
                selectedMessageGuid: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).optional(),
                ddScan: z.coerce.boolean().optional(),
                tempGuid: z.string().optional(),
                attributedBody: z.unknown().optional(),
                // Explicit transport choice (send-method selector). "apple-script" forces plain-text
                // GUI scripting; "private-api" requires the helper. Unset = prefer PA, fall back.
                method: z.enum(["private-api", "apple-script"]).optional(),
                // @mention ranges over `text` (UTF-16 indices). When present + non-empty on a
                // non-RCS chat, the send routes through the helper's `send-multipart` command.
                mentions: z
                    .array(
                        z.object({
                            start: z.coerce.number().int().min(0),
                            length: z.coerce.number().int().min(1),
                            address: z.string().min(1)
                        })
                    )
                    .optional()
            }),
            summary: "Send a text message (effects, replies, @mentions, attributed body via Private API)",
            handler: (_ctx, input) => {
                const run = async (): Promise<SendResult> => {
                    // RCS branch: route to the sidecar by guid prefix. The sidecar returns NO real
                    // messageID synchronously (libgm gives a status enum only) — the real id lands
                    // later on `/events` as a `new-message` (correlated by tmpID). So we ack with the
                    // tmpID and `viaPrivateApi:false`, exactly like the iMessage AppleScript fallback
                    // (guid absent), whose socket echo the app already reconciles by tempGuid.
                    if (routesToRcs(input.chatGuid)) {
                        assertBridgeReady();
                        const convId = rcsConversationIdFromGuid(input.chatGuid);
                        const outcome = await deps.rcsSender!.sendText(convId, input.text ?? "", input.tempGuid);
                        return { guid: outcome.tmpID, viaPrivateApi: false };
                    }
                    // @mentions (iMessage only — the RCS branch returned above; RCS ignores mentions).
                    // When the caller supplies mention ranges over a non-empty text, render them via the
                    // helper's `send-multipart` command instead of the plain `send-message` text path.
                    if (input.mentions && input.mentions.length > 0 && input.text) {
                        return deps.sender.sendMultipart({
                            chatGuid: input.chatGuid,
                            parts: buildMentionParts(input.text, input.mentions),
                            tempGuid: input.tempGuid,
                            selectedMessageGuid: input.selectedMessageGuid,
                            effectId: input.effectId
                        });
                    }
                    return deps.sender.sendText(input);
                };
                // Dedup a retried send by tempGuid so the same message isn't sent twice.
                return withIdempotency(deps, input.tempGuid, run);
            }
        }),
        defineOperation({
            name: "new-chat",
            method: "POST",
            path: "/api/v1/chat/new",
            auth: true,
            input: z.object({
                addresses: z.array(z.string().min(1)).min(1),
                message: z.string().min(1),
                service: z.string().optional(),
                method: z.string().optional()
            }),
            summary: "Create a chat with addresses + an initial message (Private API / RCS sidecar)",
            handler: async (_ctx, input) => {
                // RCS branch: when the requested service is RCS, create the conversation via the
                // sidecar (get-or-create for the first address), cache it so the read path sees it,
                // send the initial message, and return the minted `RCS;-;` chat (a bare ChatV1 —
                // the RN `SingleChat` schema accepts either `{ chat }` or a bare chat).
                if (rcsActive() && (input.service ?? "").toUpperCase() === "RCS") {
                    assertBridgeReady();
                    const address = input.addresses[0];
                    if (!address) throw new Error("new-chat: an address is required to start an RCS conversation");
                    const conv = await deps.rcsSender!.getOrCreateConversation(address);
                    deps.rcsCache?.upsertConversation(conv);
                    // Send the initial message (new-chat's `message` is required); the resulting
                    // `new-message` event fans out through the RcsListener like any other RCS send.
                    if (input.message) await deps.rcsSender!.sendText(conv.conversationID, input.message);
                    return mapRcsConversationToChat(conv, { withParticipants: true });
                }
                const { guid } = await deps.sender.createChat({
                    addresses: input.addresses,
                    service: input.service,
                    message: input.message
                });
                // The RN Chat schema requires only `guid`; the rest hydrates from the chat sync.
                return { guid };
            }
        }),
        defineOperation({
            name: "send-attachment",
            method: "POST",
            path: "/api/v1/message/attachment",
            auth: true,
            input: z.object({
                chatGuid: z.string().min(1),
                name: z.string().min(1),
                // Base64-encoded file bytes (kept on the JSON envelope — no extra dep).
                data: z.string().min(1),
                isAudioMessage: z.coerce.boolean().optional(),
                subject: z.string().optional(),
                effectId: z.string().optional(),
                selectedMessageGuid: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).optional(),
                tempGuid: z.string().optional()
            }),
            summary: "Send a file attachment (Private API / RCS sidecar)",
            handler: (_ctx, input) =>
                // Dedup a retried attachment send by tempGuid so the same file isn't sent twice.
                withIdempotency(deps, input.tempGuid, () =>
                    dispatchAttachment({
                        chatGuid: input.chatGuid,
                        name: input.name,
                        data: input.data,
                        isAudioMessage: input.isAudioMessage,
                        subject: input.subject,
                        effectId: input.effectId,
                        selectedMessageGuid: input.selectedMessageGuid,
                        partIndex: input.partIndex,
                        tempGuid: input.tempGuid
                    })
                )
        }),
        defineOperation({
            name: "send-contact",
            method: "POST",
            path: "/api/v1/message/contact",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    firstName: z.string().optional(),
                    lastName: z.string().optional(),
                    organization: z.string().optional(),
                    phones: z
                        .array(z.object({ number: z.string().min(1), label: z.string().optional() }))
                        .optional(),
                    emails: z
                        .array(z.object({ address: z.string().min(1), label: z.string().optional() }))
                        .optional(),
                    // Send fidelity, carried through exactly like send-attachment.
                    subject: z.string().optional(),
                    effectId: z.string().optional(),
                    selectedMessageGuid: z.string().optional(),
                    partIndex: z.coerce.number().int().min(0).optional(),
                    tempGuid: z.string().optional()
                })
                // A contact must carry SOMETHING — a name, an org, a phone, or an email — else the
                // generated card would be an empty "Contact" placeholder. Reject with a clear 400.
                .refine(
                    v =>
                        Boolean(
                            (v.firstName ?? "").trim() ||
                                (v.lastName ?? "").trim() ||
                                (v.organization ?? "").trim() ||
                                (v.phones?.length ?? 0) > 0 ||
                                (v.emails?.length ?? 0) > 0
                        ),
                    { message: "a contact needs at least a name, organization, phone, or email" }
                ),
            summary: "Send a contact card — server builds a vCard 3.0 and sends it as an attachment",
            handler: (_ctx, input) => {
                // Server-side vCard assembly: the client sends structured fields, we build a
                // standards-correct .vcf and route the bytes through the SAME attachment pipeline
                // send-attachment uses (iMessage Private API, or the RCS sidecar by guid prefix).
                const contact: ContactCardV1 = {
                    firstName: input.firstName,
                    lastName: input.lastName,
                    organization: input.organization,
                    phones: input.phones,
                    emails: input.emails
                };
                const data = Buffer.from(buildVCard(contact), "utf8").toString("base64");
                const name = contactFileName(contact);
                // Dedup a retried contact send by tempGuid so the same card isn't sent twice.
                return withIdempotency(deps, input.tempGuid, () =>
                    dispatchAttachment({
                        chatGuid: input.chatGuid,
                        name,
                        data,
                        subject: input.subject,
                        effectId: input.effectId,
                        selectedMessageGuid: input.selectedMessageGuid,
                        partIndex: input.partIndex,
                        tempGuid: input.tempGuid
                    })
                );
            }
        }),
        defineOperation({
            name: "send-reaction",
            method: "POST",
            path: "/api/v1/message/react",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    // Classic tapback name or the emoji selector "emoji"/"-emoji" (macOS 15+).
                    reactionType: z.string().min(1),
                    messageGuid: z.string().min(1),
                    // The emoji glyph, required when reactionType is "emoji"/"-emoji".
                    reactionEmoji: z.string().min(1).optional(),
                    partIndex: z.coerce.number().int().min(0).optional()
                })
                // An emoji tapback needs a glyph; a classic tapback must not carry one (else the
                // glyph would silently override the named type into an emoji tapback).
                .refine(v => !/^-?emoji$/i.test(v.reactionType) || (v.reactionEmoji?.length ?? 0) > 0, {
                    message: 'reactionEmoji is required when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                })
                .refine(v => /^-?emoji$/i.test(v.reactionType) || v.reactionEmoji === undefined, {
                    message: 'reactionEmoji is only valid when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                }),
            summary: "Send a tapback — classic or an arbitrary-emoji tapback (Private API / RCS sidecar)",
            handler: async (_ctx, input) => {
                // RCS branch: map the BB tapback → an emoji + add/remove, target the sidecar message id
                // (strip the `rcs-` guid prefix). A tapback with no RCS-emoji representation (e.g. a
                // sticker tapback) errors cleanly rather than silently no-op'ing.
                if (routesToRcs(input.chatGuid)) {
                    assertBridgeReady();
                    const resolved = resolveOutboundReaction(input.reactionType, input.reactionEmoji);
                    if (!resolved) {
                        throw new Error(`RCS reactions cannot represent tapback "${input.reactionType}"`);
                    }
                    const targetId = input.messageGuid.startsWith(RCS_MSG_GUID_PREFIX)
                        ? input.messageGuid.slice(RCS_MSG_GUID_PREFIX.length)
                        : input.messageGuid;
                    await deps.rcsSender!.sendReaction(
                        rcsConversationIdFromGuid(input.chatGuid),
                        targetId,
                        resolved.emoji,
                        resolved.action
                    );
                    // No synchronous reaction guid from Google Messages; ack the target guid (the app
                    // reconciles its optimistic tapback on the `/events` echo). Mirrors send-message RCS.
                    return { guid: input.messageGuid, viaPrivateApi: false };
                }
                return deps.sender.sendReaction({
                    chatGuid: input.chatGuid,
                    messageGuid: input.messageGuid,
                    reactionType: input.reactionType,
                    emoji: input.reactionEmoji,
                    partIndex: input.partIndex
                });
            }
        }),
        defineOperation({
            name: "start-typing",
            method: "POST",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Start the typing indicator (Private API)",
            handler: async (_ctx, input) => {
                if (routesToRcs(input.guid)) {
                    // RCS: real sidecar `POST /typing` (start).
                    await deps.rcsSender!.setTyping(rcsConversationIdFromGuid(input.guid), true);
                    return { typing: true };
                }
                await deps.sender.setTyping(input.guid, true);
                return { typing: true };
            }
        }),
        defineOperation({
            name: "stop-typing",
            method: "DELETE",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Stop the typing indicator (Private API)",
            handler: async (_ctx, input) => {
                if (routesToRcs(input.guid)) {
                    // RCS: the sidecar's typing route is START-ONLY — this POSTs typing:false but the
                    // sidecar treats it as a no-op (the recipient indicator times out). See RcsSender.
                    await deps.rcsSender!.setTyping(rcsConversationIdFromGuid(input.guid), false);
                    return { typing: false };
                }
                await deps.sender.setTyping(input.guid, false);
                return { typing: false };
            }
        }),
        defineOperation({
            name: "mark-chat-read",
            method: "POST",
            path: "/api/v1/chat/:guid/read",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Mark a chat read (Private API)",
            handler: async (_ctx, input) => {
                if (routesToRcs(input.guid)) {
                    // RCS: real sidecar `POST /mark-read` (defaults to the conversation's latest message).
                    await deps.rcsSender!.markRead(rcsConversationIdFromGuid(input.guid));
                    return { read: true };
                }
                await deps.sender.markRead(input.guid);
                return { read: true };
            }
        }),
        defineOperation({
            name: "edit-message",
            method: "POST",
            path: "/api/v1/message/:guid/edit",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                editedText: z.string(),
                backwardsCompatText: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).optional()
            }),
            summary: "Edit a sent message (Private API, macOS 13+)",
            handler: (_ctx, input) =>
                deps.sender.editMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    editedText: input.editedText,
                    backwardsCompatText: input.backwardsCompatText,
                    partIndex: input.partIndex
                })
        }),
        defineOperation({
            name: "unsend-message",
            method: "POST",
            path: "/api/v1/message/:guid/unsend",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                partIndex: z.coerce.number().int().min(0).optional()
            }),
            summary: "Unsend a message (Private API, macOS 13+)",
            handler: async (_ctx, input) => {
                await deps.sender.unsendMessage({ chatGuid: input.chatGuid, messageGuid: input.guid, partIndex: input.partIndex });
                return { unsent: true };
            }
        }),
        // ── Group management (Private API — helper drives IMChat directly) ─────────────
        defineOperation({
            name: "rename-chat",
            method: "PUT",
            path: "/api/v1/chat/:guid",
            auth: true,
            // displayName may be empty (clearing a group's custom name is valid in iMessage).
            input: z.object({ guid: z.string().min(1), displayName: z.string() }),
            summary: "Rename a group chat (Private API)",
            handler: async (_ctx, input) => {
                await deps.sender.renameChat(input.guid, input.displayName);
                return readChatBack(deps.chatReader, input.guid);
            }
        }),
        defineOperation({
            name: "update-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participant/:action",
            auth: true,
            input: z.object({
                guid: z.string().min(1),
                action: z.enum(["add", "remove"]),
                address: z.string().min(1)
            }),
            summary: "Add or remove a group participant (Private API)",
            handler: async (_ctx, input) => {
                if (input.action === "add") await deps.sender.addParticipant(input.guid, input.address);
                else await deps.sender.removeParticipant(input.guid, input.address);
                return readChatBack(deps.chatReader, input.guid);
            }
        }),
        defineOperation({
            name: "leave-chat",
            method: "POST",
            path: "/api/v1/chat/:guid/leave",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Leave a group chat (Private API)",
            handler: async (_ctx, input) => {
                await deps.sender.leaveChat(input.guid);
                return { left: true };
            }
        }),
        defineOperation({
            // The SET counterpart is the multipart route in `groupIconRoutes.ts` (an uploaded image
            // can't ride the JSON operation layer); removal has no body, so it's a plain operation.
            name: "remove-group-icon",
            method: "DELETE",
            path: "/api/v1/chat/:guid/icon",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Remove a group chat's photo (Private API)",
            handler: async (_ctx, input) => {
                // An empty filePath tells the helper's `update-group-photo` to clear the photo.
                await deps.sender.setGroupPhoto(input.guid);
                return { removed: true };
            }
        }),
        defineOperation({
            name: "mark-chat-unread",
            method: "POST",
            path: "/api/v1/chat/:guid/unread",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Mark a chat unread (Private API)",
            // iMessage-only: the RCS sidecar has no unread endpoint, so (unlike mark-chat-read)
            // there's no RCS branch — an RCS guid would surface a clean Private-API error.
            handler: async (_ctx, input) => {
                await deps.sender.markUnread(input.guid);
                return { unread: true };
            }
        }),
        // ── Destructive deletes (Private API only; no AppleScript path, no undo) ────────────
        defineOperation({
            name: "delete-chat",
            method: "DELETE",
            path: "/api/v1/chat/:guid",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            summary: "Delete a chat from Messages (Private API — DESTRUCTIVE, no undo)",
            handler: async (_ctx, input) => {
                await deps.sender.deleteChat(input.guid);
                return { deleted: true };
            }
        }),
        defineOperation({
            name: "delete-message",
            method: "DELETE",
            path: "/api/v1/message/:guid",
            auth: true,
            // chatGuid is required (the helper locates the message within its chat, like unsend).
            // The client sends it in the body or as ?chatGuid= — the router merges both into input.
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                partIndex: z.coerce.number().int().min(0).optional()
            }),
            summary: "Delete a message from a conversation (Private API — DESTRUCTIVE, no undo)",
            handler: async (_ctx, input) => {
                await deps.sender.deleteMessage({ chatGuid: input.chatGuid, messageGuid: input.guid, partIndex: input.partIndex });
                return { deleted: true };
            }
        })
    ];
}

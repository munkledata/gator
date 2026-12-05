/**
 * BlueBubbles v1 per-entity wire DTOs — **FROZEN**.
 *
 * These are the canonical shapes the server emits inside the {@link ResponseFormat}
 * envelope (`data`) for each domain entity. Like the envelope, thousands of deployed
 * Android/iOS/desktop/web clients parse these fields by name, so this contract must
 * remain byte-compatible forever. New, additive fields are allowed; renames/removals
 * are not.
 *
 * This file is the single typed source of truth for those shapes. The `bbd`
 * serializers (`serializeMessage`/`serializeChat`/`serializeHandle`/`serializeAttachment`)
 * are annotated to return these interfaces, so `tsc` fails the moment a serializer
 * drops or renames a field versus this contract.
 */

/** Public RCS optimistic-send identity bounds shared by server schemas and clients. */
export const RCS_TEMP_GUID_MAX_BYTES = 256;
export const RCS_ATTEMPT_GUID_MAX_CHARS = 128;
export const RCS_CLIENT_ATTEMPT_GENERATION_MAX = 2_147_483_647;
/** Defensive ceiling shared by received reply normalization and outbound reply validation. */
export const MESSAGE_PART_INDEX_MAX = 10_000;
/** Maximum number of original/current part identities emitted for one aggregate message. */
export const MESSAGE_PART_TOPOLOGY_MAX_PARTS = 128;
/** Maximum number of attachment-to-part ownership rows emitted for one aggregate message. */
export const MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP = 256;
/** Maximum UTF-8 size of one opaque Apple attachment GUID in normalized topology. */
export const MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES = 1_024;
/** Maximum revisions retained for one Apple message part. */
export const MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART = 64;
/** Maximum revisions retained across all parts of one aggregate message. */
export const MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS = 512;
/** Maximum decoded UTF-8 text retained for one edit-history revision. */
export const MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES = 65_536;
/** Bounds for the additive attributed-body projection (four styles and mention presence). */
export const MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES = 65_536;
export const MESSAGE_ATTRIBUTED_BODY_MAX_RUNS = 512;
export const MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS = [
    "__kIMTextBoldAttributeName",
    "__kIMTextItalicAttributeName",
    "__kIMTextUnderlineAttributeName",
    "__kIMTextStrikethroughAttributeName"
] as const;
/**
 * Marks a run that is a confirmed @mention. Only its presence crosses the wire, always as 1: Apple
 * stores the mentioned handle as the value, and that address never leaves the server.
 */
export const MESSAGE_ATTRIBUTED_BODY_MENTION_KEY = "__kIMMentionConfirmedMention";

/** Sanitized visual styles and mention presence only; no raw Apple attributes or attachment metadata. */
export type MessageAttributedBodyV1 = [
    {
        string: string;
        runs: {
            /** Contiguous UTF-16 NSRange: start, length. */
            range: [number, number];
            attributes: Partial<
                Record<
                    (typeof MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS)[number] | typeof MESSAGE_ATTRIBUTED_BODY_MENTION_KEY,
                    1
                >
            >;
        }[];
    }
];

export type MessagePartKindV1 = "text" | "attachment" | "unknown";

/**
 * Bounded, additive Apple aggregate-message topology. Consumers may classify partial retraction
 * only when `complete` is true; false explicitly means some part or attachment owner was ambiguous.
 */
export interface MessagePartTopologyV1 {
    complete: boolean;
    /** Exact original Apple part ids, sorted numerically; gaps and non-zero starts are preserved. */
    originalPartIndexes: number[];
    /** Current/surviving parts in attributed-body order. */
    currentParts: {
        index: number;
        kind: MessagePartKindV1;
        /** Present only when one or more file-transfer GUIDs were proven for this Apple part. */
        attachmentGuids?: string[];
    }[];
    /** Complete GUID → original Apple-part ownership when `complete` is true. */
    attachmentOwnership: { attachmentGuid: string; partIndex: number }[];
}

/**
 * The v1 message DTO clients receive. Field shapes are wire-compatible with the
 * legacy `MessageResponse` (this is a representative subset; more fields are added
 * as the message read operations are migrated).
 */
export type MessageV1 = MessageV1Fields & MessageRcsAttemptOwnershipV1;

type MessageRcsAttemptOwnershipV1 =
    | {
          isFromMe: boolean;
          tempGuid?: never;
          attemptGuid?: never;
          clientAttemptGeneration?: never;
      }
    | {
          isFromMe: true;
          /** The app's logical optimistic-bubble identity. */
          tempGuid: string;
          /** The server-admitted physical RCS send attempt. */
          attemptGuid: string;
          /** The app's compare-and-set generation for rejecting a delayed older result. */
          clientAttemptGeneration: number;
      };

interface MessageV1Fields {
    guid: string;
    /** Opaque Google pairing epoch; present on epoch-qualified RCS messages only. */
    providerEpoch?: string;
    /**
     * The chat.db ROWID under the legacy BlueBubbles field name. Always emitted (null only
     * when the source row didn't carry ROWID, e.g. a hydrated lastMessage). The app's
     * incremental sync pages by MAX(originalROWID) → `afterRowId` (monotonic, tie-free).
     */
    originalROWID: number | null;
    text: string | null;
    /**
     * Additive bounded bold/italic/underline/strikethrough runs in the client's `{ string, runs }`
     * format. Omitted for plain, malformed, oversized, or retracted attributed bodies.
     */
    attributedBody?: MessageAttributedBodyV1;
    subject: string | null;
    dateCreated: number | null;
    dateRead: number | null;
    dateDelivered: number | null;
    dateEdited: number | null;
    /** When the message was unsent (macOS 13+ "retract"), Unix ms; null otherwise. */
    dateRetracted: number | null;
    isDelivered: boolean;
    isRead: boolean;
    isSent: boolean;
    /**
     * Additive: chat.db's `error` code for a message that failed (for example an iMessage that
     * could not be delivered). Presence-driven: emitted only when non-zero, so an ordinary message
     * stays byte-identical to before. Old servers omit it; absent means no reported failure.
     */
    error?: number;
    /** Apple delivered-tier flags: message delivered without a recipient notification. */
    wasDeliveredQuietly: boolean;
    /** Apple delivered-tier flags: recipient was notified of delivery. */
    didNotifyRecipient: boolean;
    isAudioMessage: boolean;
    itemType: number | null;
    groupTitle: string | null;
    groupActionType: number | null;
    associatedMessageGuid: string | null;
    /**
     * Reaction name, or the stringified code, or null. Classic tapbacks: "love"/"-love",
     * "like"/"-like", "dislike", "laugh", "emphasize", "question". macOS 15 / iOS 18+:
     * "emoji"/"-emoji" (arbitrary-emoji tapback — the glyph is in `associatedMessageEmoji`)
     * and "sticker"/"-sticker".
     */
    associatedMessageType: string | null;
    /**
     * The literal emoji character for an emoji tapback (`associatedMessageType` "emoji"/"-emoji",
     * macOS 15 / iOS 18+). null for classic tapbacks, non-reaction messages, and chat.dbs from
     * macOS 14 and earlier (which lack the `associated_message_emoji` column).
     */
    associatedMessageEmoji: string | null;
    balloonBundleId: string | null;
    expressiveSendStyleId: string | null;
    threadOriginatorGuid: string | null;
    /**
     * Additive: the zero-based part of `threadOriginatorGuid` targeted by this reply. Apple stores
     * this as a composite text value in chat.db; the server emits only a conservatively validated,
     * bounded numeric part and otherwise emits null. Old servers omit this key.
     */
    threadOriginatorPart: number | null;
    partCount: number | null;
    /**
     * Additive normalized multipart identity. Current capable servers emit `complete: false` rather
     * than guessing when a lean payload, malformed archive, or incomplete attachment hydration
     * prevents exact ownership. Old servers omit this field entirely.
     */
    messagePartTopology?: MessagePartTopologyV1;
    /**
     * Additive (macOS 13+): per-part edit history and unsent ("retracted") part indexes,
     * parsed from the `message_summary_info` blob. Presence-driven (style (b)) — present only
     * on an edited or unsent message whose blob parsed to real data; omitted entirely otherwise,
     * so an ordinary message stays byte-identical to before. `editedParts` maps a part index to
     * its ordered revisions ([0] = original … [last] = current), each carrying the edit time
     * (Unix ms, null if unknown) and the decoded text (null if undecodable). `retractedParts`
     * lists the indexes of parts the sender unsent. Each inner key is itself omitted when its
     * source is absent/empty.
     */
    messageSummaryInfo?: {
        editedParts?: Record<number, { date: number | null; text: string | null }[]>;
        retractedParts?: number[];
    };
    /**
     * Additive (macOS 15 / iOS 18+ Apple "Send Later"): present and `true` only for a scheduled
     * message (`message.schedule_type === 2`). Presence-driven (style (b)) — omitted entirely for
     * ordinary messages and on older macOS that lacks the column, so those stay byte-identical.
     *
     * The LIVE event path suppresses still-PENDING scheduled rows entirely; this flag exists for the
     * sync/query paths (`queryAfter`/`getChatMessages`), which do NOT filter and so return a synced
     * scheduled row. Apple's raw `is_sent` is already 1 while pending; the server normalizes wire
     * `isSent` to false while schedule_state is 1 or 2, so clients can badge pending as
     * `isScheduled && !isSent`.
     */
    isScheduled?: boolean;
    /**
     * Additive: the decoded rich-link preview of a URL balloon
     * (`balloonBundleId === "com.apple.messages.URLBalloonProvider"`) — the LPLinkMetadata
     * the SENDER's device already fetched (title/summary/site + image/icon/video URLs), so a
     * client can render the link card without re-fetching the URL. Presence-driven (style
     * (b)): present only when the `payload_data` blob decodes to real data; omitted for
     * non-URL messages, app balloons, and placeholder RichLinks (link sent before its
     * metadata resolved), so those stay byte-identical to before. No capability flag —
     * clients use-if-present and fall back to their own fetch otherwise.
     */
    payloadData?: {
        urlData: {
            /** The resolved page URL, usually post-redirect. */
            url: string | null;
            /** The URL as originally typed/sent. */
            originalUrl: string | null;
            title: string | null;
            summary: string | null;
            siteName: string | null;
            /** LPLinkMetadata itemType (e.g. "article", "product.item"). */
            itemType: string | null;
            /** Preview image URL the sender's device recorded (public https, typically a CDN). */
            imageUrl: string | null;
            iconUrl: string | null;
            videoUrl: string | null;
        }[];
    };
    /**
     * Additive: appears only when the caller passed the matching `attachments` `with`
     * hydration. A no-`with` query is byte-identical to before — the key is omitted
     * entirely, not set to undefined or `[]`.
     */
    attachments?: AttachmentV1[];
    /**
     * Additive: the chats this message belongs to. Appears only when the caller passed
     * the `chats` `with` hydration (incremental sync, which routes each message to a chat
     * via `chats[0].guid`). Omitted entirely otherwise — byte-identical to before.
     */
    chats?: ChatV1[];
    /**
     * Additive: the message's sender handle. Appears only when the caller passed the
     * `handle` `with` hydration; `null` when no sender resolves. Omitted entirely
     * otherwise — byte-identical to before.
     */
    handle?: HandleV1 | null;
    /**
     * Additive: Apple's `message.is_spam` flag. Emitted only while the server advertises
     * {@link ServerInfoV1.supports_apple_screening} and the chat.db has the column; omitted
     * otherwise, so those messages stay byte-identical to before.
     */
    isSpam?: boolean;
}

/**
 * The `message-deleted` event payload (schema-gaps P6, macOS 13+). Emitted when a message
 * lands in "Recently Deleted" (`chat_recoverable_message_join`) so clients can remove it from
 * their local store/UI — the ROWID/max-date cursor only ever sees inserts and updates, never a
 * deletion. Gated on {@link ServerInfoV1.supports_message_deleted}; a client that predates the
 * capability simply never receives the event.
 */
export interface MessageDeletedV1 {
    /** GUID of the deleted message (recovered by joining `message`). */
    guid: string;
    /** GUID of the chat the message was in (from `chat`); null if it couldn't be resolved. */
    chatGuid: string | null;
    /** When the message was deleted, Unix ms (from `delete_date`); null only if unset. */
    dateDeleted: number | null;
}

/**
 * A page of deleted messages. The legacy arm preserves the exact original wire shape;
 * continuation metadata is additive and must be emitted as a pair.
 */
export type MessageDeletedPageV1 =
    | {
          deleted: MessageDeletedV1[];
          cursor?: never;
          hasMore?: never;
      }
    | {
          deleted: MessageDeletedV1[];
          /** Opaque, server-issued cursor. Durable even on the terminal page for later polling. */
          cursor: string;
          /** Whether the client should request another page using `cursor`. */
          hasMore: boolean;
      };

/**
 * The v1 chat DTO. Field shapes are wire-compatible with the legacy `ChatResponse`
 * (guid, chatIdentifier, displayName, style, isArchived, groupId).
 *
 * `participants` and `lastMessage` are additive: they appear only when the caller
 * passed the matching `with` hydration (and supplied `extra`). A no-`with` query is
 * byte-identical to before — the keys are omitted entirely, not set to undefined.
 */
export interface ChatV1 {
    guid: string;
    /** Opaque Google pairing epoch; present on epoch-qualified RCS chats only. */
    providerEpoch?: string;
    chatIdentifier: string | null;
    displayName: string | null;
    style: number | null;
    isArchived: boolean;
    groupId: string | null;
    participants?: HandleV1[];
    lastMessage?: MessageV1 | null;
    /**
     * Additive (macOS 26): the GUID of the chat's synced "transcript background" (chat
     * wallpaper), when one is set. Present only for chats that have a background — a chat
     * without one is byte-identical to before (key omitted). Also serves as the version key:
     * fetch `GET /api/v1/chat/:guid/background` and refetch when this GUID changes.
     */
    backgroundChannelGuid?: string | null;
    /**
     * Additive: the attachment id of a group chat's own photo, when one is set. Present only for
     * groups (style 43) that have a photo; every other chat is byte-identical (key omitted). Also
     * the version key: fetch `GET /api/v1/chat/:guid/icon` and refetch when this id changes.
     */
    groupPhotoGuid?: string | null;
    /**
     * Additive: Unix-ms timestamp of the newest message the user has read on the Mac
     * (chat.last_read_message_timestamp), letting a client reconcile per-chat read markers.
     * Presence-driven (style (b)) — present (as `number | null`, null for the never-read
     * sentinel) only when the source row projected the column; omitted entirely on older
     * macOS that lacks it, so those chats stay byte-identical to before.
     */
    lastReadMessageTimestamp?: number | null;
    /**
     * Additive: Apple's `chat.is_filtered` flag — true when Messages moved the chat out of its
     * main list (unknown-sender screening). Emitted only while the server advertises
     * {@link ServerInfoV1.supports_apple_screening} and the chat.db has the column; omitted
     * otherwise, so those chats stay byte-identical to before.
     */
    isFiltered?: boolean;
}

/** v1 handle DTO — wire-compatible with the legacy HandleResponse. */
export interface HandleV1 {
    address: string;
    country: string | null;
    uncanonicalizedId: string | null;
    service: string | null;
}

/** v1 attachment DTO (metadata) — wire-compatible subset of the legacy AttachmentResponse. */
export interface AttachmentV1 {
    guid: string;
    /** Opaque Google pairing epoch; present on epoch-qualified RCS attachments only. */
    providerEpoch?: string;
    uti: string | null;
    mimeType: string | null;
    transferName: string | null;
    totalBytes: number | null;
    isSticker: boolean;
    hideAttachment: boolean;
    /**
     * Additive: pixel dimensions of an image attachment, so a client can size the image
     * bubble before downloading the bytes (matches the legacy `AttachmentResponse.height`/
     * `width`). Computed from the file via `sips` and null when unknown — a non-image, a
     * missing/unreadable file, or a server that never resolved it. Always emitted (as
     * `number | null`) to keep the shape uniform, like `totalBytes`.
     */
    height: number | null;
    width: number | null;
    /**
     * Additive (macOS 15.1+): Genmoji image identity; present only on Genmoji attachments.
     * Presence-driven (style (b)) — omitted entirely on ordinary attachments and on older
     * macOS that lacks the column, so a non-Genmoji attachment stays byte-identical.
     */
    emojiImageContentIdentifier?: string;
    /** Additive (macOS 15.1+): Genmoji natural-language description (alt text). Presence-driven — see above. */
    emojiImageShortDescription?: string;
    /**
     * Additive: present (always `true`) only on a still image that is a Live Photo, i.e. Messages
     * kept its motion clip beside it. `GET /api/v1/attachment/:guid/live` streams that clip as
     * video/quicktime. Omitted on every other attachment, and when the still's pixel size could not
     * be read, so the wire stays byte-identical for them. Advertised by `supports_live_photo`.
     */
    hasLivePhoto?: true;
}

/** Header that binds a paged repair read to an active version-1 snapshot lease. */
export const REPAIR_SNAPSHOT_HEADER = "x-gator-repair-snapshot" as const;

/** Request body for the authenticated repair-snapshot control endpoint. */
export type RepairSnapshotRequestV1 =
    { action: "begin" } | { action: "finish"; token: string } | { action: "cancel"; token: string };

/** Successful result from the repair-snapshot control endpoint. */
export type RepairSnapshotResultV1 =
    | {
          version: 1;
          action: "begin";
          token: string;
          /** Lease expiry as Unix epoch milliseconds. */
          expiresAt: number;
      }
    | { version: 1; action: "finish"; stable: true }
    | { version: 1; action: "cancel"; cancelled: boolean };

/** Exact FCM wire-version marker shared by capability negotiation and device registration. */
export const FCM_PUSH_ENCRYPTION_TYPE = "AEAD_GCM_V2_DEVICE" as const;

/**
 * Optional FCM registration extension for clients that own a random 256-bit push key.
 * `key` is the canonical, unpadded base64url encoding of exactly 32 random bytes. The
 * server acknowledges this exact `type` after it has protected the key at rest.
 */
export interface FcmPushEncryptionRegistrationV2 {
    type: typeof FCM_PUSH_ENCRYPTION_TYPE;
    key: string;
}

/**
 * The v1 `GET /api/v1/server/info` payload. `server_version` is the field upstream
 * (and the app) actually reads for the version; `version` is kept for parity.
 * `proxy_service` is the active tunnel provider name, or null when none is configured.
 */
export interface ServerInfoV1 {
    version: string;
    server_version: string;
    /** Human-readable macOS version, e.g. "Sequoia 15.5" — the app's "macOS" status row. */
    os_version: string;
    private_api: boolean;
    proxy_service: string | null;
    supports_header_auth: boolean;
    /** Additive: Socket.IO accepts the credential in its handshake `auth` object. */
    supports_socket_auth: boolean;
    /** Additive: authenticated clients can mint short-lived, resource-scoped byte-route URLs. */
    supports_download_grants: boolean;
    /**
     * Additive: authenticated clients can request bounded, public-address-pinned link metadata.
     * Preview artwork is returned only as embedded validated bytes, never as a remote image URL.
     */
    supports_url_preview_proxy?: boolean;
    /**
     * Additive: `GET /api/v1/attachment/:guid/poster?width=N` returns a small JPEG of one frame of
     * an iMessage video attachment (longest side at most N, 64 to 1024, default 512). It never
     * returns the video itself:
     * - 404 means there is no poster for this attachment;
     * - 503 means busy, so try again later.
     * Old servers omit this field, which clients must treat as false.
     */
    supports_video_poster?: boolean;
    /**
     * Additive: Live Photos. A still image that has a motion clip carries `hasLivePhoto: true`, and
     * `GET /api/v1/attachment/:guid/live` (the still's GUID) streams the clip as video/quicktime,
     * with Range. 404 means no clip: not a Live Photo, or the clip is missing or failed a check.
     */
    supports_live_photo?: boolean;
    /**
     * Additive: the streamed upload route can send one RCS media attachment and its text in one
     * transport mutation. Old servers omit this field, which clients must treat as false.
     */
    supports_rcs_text_with_attachment?: boolean;
    /**
     * Additive: a reviewed, connected iMessage transport can send attachment + text as one message.
     * The current retired-helper build emits false. Old servers omit it and clients must fail closed.
     */
    supports_imessage_text_with_attachment?: boolean;
    /**
     * Additive: the server currently has an authenticated, read-only Messages helper that can
     * answer the bounded iMessage reachability lookup. This does not authorize any mutation.
     */
    supports_imessage_availability?: boolean;
    /** Additive: the authenticated Messages helper can answer bounded, read-only account status. */
    supports_imessage_account_status?: boolean;
    /** Additive: an independently gated helper can set and verify a vetted iMessage send-from alias. */
    supports_imessage_alias_change?: boolean;
    /** Additive: a separately gated helper can mark an existing one-to-one iMessage chat read or unread. */
    supports_imessage_read_state?: boolean;
    /** Additive: a separately gated, authenticated helper can start/stop typing in an existing one-to-one iMessage chat. */
    supports_imessage_typing?: boolean;
    /**
     * Additive: the authenticated Messages helper can create a one-to-one iMessage chat with a
     * plain-text initial message. This does not enable other Private API mutations. Old servers
     * omit this field and clients must treat it as false.
     */
    supports_imessage_new_chat?: boolean;
    /** Additive: one file up to 10 MiB to an existing one-to-one iMessage chat. */
    supports_imessage_attachment_upload?: boolean;
    /** Additive: independently gated M4A voice upload to an existing one-to-one iMessage chat. */
    supports_imessage_voice_upload?: boolean;
    /** Additive: the narrow attachment upload also accepts PDF on a verified PDF-capable helper. */
    supports_imessage_pdf_attachment_upload?: boolean;
    /** Additive: the narrow attachment upload accepts bounded plain text in the same iMessage. */
    supports_imessage_attachment_caption_upload?: boolean;
    /** Separately gated classic tapbacks on a proven one-to-one iMessage target. */
    supports_imessage_reactions?: boolean;
    /**
     * Additive: POST /message/react accepts an optional tempGuid retry key on iMessage tapbacks; a retry
     * with the same key replays the first answer instead of sending again.
     */
    supports_imessage_reaction_temp_guid?: boolean;
    /** Separately gated plain-text send with one of the twelve allowlisted iMessage effects. */
    supports_imessage_effects?: boolean;
    /** Separately gated bounded mention send to a proven existing iMessage group. */
    supports_imessage_mentions?: boolean;
    /** Separately gated bounded formatting send to a proven existing one-to-one iMessage chat. */
    supports_imessage_formatted_messages?: boolean;
    /** Separately gated rename of one exact existing iMessage group. */
    supports_imessage_group_rename?: boolean;
    /** Separately gated photo set/remove for one proven existing iMessage group. */
    supports_imessage_group_photo?: boolean;
    /** Separately gated add of one reachable non-local participant to a proven iMessage group. */
    supports_imessage_group_participant_add?: boolean;
    /** Separately gated removal of one existing non-local participant from a proven iMessage group. */
    supports_imessage_group_participant_remove?: boolean;
    /** Separately gated leave of one proven existing iMessage group. */
    supports_imessage_group_leave?: boolean;
    /** Separately gated creation of one plain Apple FaceTime link; old servers omit it. */
    supports_facetime_link_creation?: boolean;
    /** Separately gated one-target FaceTime call start; old servers omit it. */
    supports_facetime_call_start?: boolean;
    /** Separately gated exact-call answer command; old servers omit it. */
    supports_facetime_call_answer?: boolean;
    /** Separately gated exact-call leave command; old servers omit it. */
    supports_facetime_call_leave?: boolean;
    /** Separately gated plain-text part-zero replies to a proven message in a one-to-one iMessage chat. */
    supports_imessage_replies?: boolean;
    /** Separately gated edit of one recent, sent, non-retracted part-zero plain-text iMessage. */
    supports_imessage_edit?: boolean;
    /** Separately gated unsend of one recent, sent, non-retracted part-zero plain-text iMessage. */
    supports_imessage_unsend?: boolean;
    /** Separately gated ordinary plain-text send with an exact native message UUID acknowledgement. */
    supports_imessage_plain_text?: boolean;
    /** Separately gated deletion of one exact whole message from Mac Messages history. */
    supports_imessage_remote_delete?: boolean;
    /** Separately gated current-location card to a proven existing one-to-one iMessage chat. */
    supports_imessage_location?: boolean;
    /** Separately gated scheduled one-file sends through the narrow iMessage attachment command. */
    supports_imessage_scheduled_attachment?: boolean;
    /**
     * FP-006 (additive, default false): restored iMessage features behind the new Messages helper
     * build and an owner setting. Group tapbacks; emoji tapbacks; tapbacks on part > 0; group
     * replies; replies to part > 0; group edit; group unsend; group effects; group read state; group
     * contact cards; group location cards; the multi-file upload route
     * (`POST /api/v1/message/attachments/upload`, more types, 1000 MiB per file, 1000 MiB total);
     * multi-file uploads to groups; and a subject line on `/api/v1/message/text`.
     */
    supports_imessage_group_reactions?: boolean;
    supports_imessage_emoji_reactions?: boolean;
    supports_imessage_part_reactions?: boolean;
    supports_imessage_group_replies?: boolean;
    supports_imessage_part_replies?: boolean;
    supports_imessage_group_edit?: boolean;
    supports_imessage_group_unsend?: boolean;
    supports_imessage_group_effects?: boolean;
    supports_imessage_group_read_state?: boolean;
    supports_imessage_group_contact?: boolean;
    supports_imessage_group_location?: boolean;
    supports_imessage_attachments_v2?: boolean;
    supports_imessage_group_attachment_upload?: boolean;
    supports_imessage_subject?: boolean;
    /** FP-006: remove one exact iMessage group's name (POST /api/v1/chat/:guid/rename/clear). */
    supports_imessage_group_name_clear?: boolean;
    /** FP-006: start (or reuse) one iMessage group and send its first message (POST /api/v1/chat/new-group). */
    supports_imessage_group_create?: boolean;
    /**
     * FP-006 multi-file upload limits in bytes (`POST /api/v1/message/attachments/upload`): one file,
     * and all files of one message together. Older servers omit both; clients then assume 100 MiB
     * per file and 200 MiB per message.
     */
    imessage_restored_attachment_max_file_bytes?: number;
    imessage_restored_attachment_max_total_bytes?: number;
    /** Additive: message payloads use the bounded {@link MessagePartTopologyV1} contract. */
    supports_message_part_topology?: boolean;
    /**
     * Additive: the server supports token-bound repair pages and the repair-snapshot control
     * endpoint. Old servers omit this field, which clients must treat as unsupported.
     */
    supports_repair_snapshot?: boolean;
    /** Negotiated Apple-source delete/restore stream; legacy delete-only clients are unchanged. */
    supports_message_state_sync?: boolean;
    message_state_sync_version?: 1;
    /** The verified local Messages database source, not an inferred Apple account login. */
    imessage_provider_epoch?: string | null;
    supports_provider_repair_snapshot?: boolean;
    /**
     * Additive: RCS sends can round-trip a durable ownership triple through acknowledgements,
     * live message events, failure events, and cached message queries. Old servers omit it.
     */
    supports_rcs_send_attempt_ownership?: boolean;
    /** Additive: all public RCS chat/message/media ids carry the current Google pairing epoch. */
    supports_rcs_epoch_qualified_ids?: boolean;
    /** Additive: POST /rcs/chat/find-or-create returns one one-to-one RCS chat without sending. */
    supports_rcs_find_or_create_chat?: boolean;
    /** Current pairing epoch; null while RCS identity is unavailable or not durably paired. */
    rcs_provider_epoch?: string | null;
    /**
     * Additive: FCM registration accepts {@link FcmPushEncryptionRegistrationV2}, stores its
     * random device key behind the server's Keychain-backed vault, and acknowledges the exact
     * version. Old servers omit this field, which clients must treat as unsupported.
     */
    supports_fcm_device_encryption?: boolean;
    /**
     * Additive: FCM registration accepts the final scoped V3 identity/key contract and returns its
     * exact device/principal/installation binding. Old servers omit this field; clients must not
     * attempt V3 enrollment unless its value is exactly true.
     */
    supports_fcm_push_encryption_v3?: boolean;
    /**
     * Additive: an enrolled V3 device can replace its push key with an idempotent, version-bound
     * rotation while retaining only a bounded receive overlap for already-issued envelopes.
     */
    supports_fcm_push_key_rotation?: boolean;
    /**
     * Additive: the local dashboard can issue a revocable per-device bearer whose access is
     * limited to explicit non-admin scopes. Old servers omit this field.
     */
    supports_scoped_device_credentials?: boolean;
    /** Compatibility field retained for older clients; current servers always report false. */
    legacy_query_auth: boolean;
    /** Always true while `legacy_query_auth` exists so clients know to migrate away from it. */
    legacy_query_auth_deprecated: boolean;
    /** ISO date on which reusable query-credential support was removed. */
    legacy_query_auth_removal_date: string;
    /**
     * Additive (schema-gaps P6): true when the server can detect message deletions and emit the
     * `message-deleted` event — i.e. this macOS has the `chat_recoverable_message_join`
     * ("Recently Deleted") table and the reader is enabled. The app gates its deletion handling
     * on this. Always emitted as a boolean (matches `supports_header_auth`); an old server that
     * predates it reads as `undefined` (falsy) on the client, byte-identical to before.
     */
    supports_message_deleted: boolean;
    /**
     * Additive: the authenticated `POST /api/v1/message/search/bounded` text-search contract is
     * usable against this installation's live chat.db schema. Old servers omit this field and
     * clients must retain their local-only search path.
     */
    supports_message_search: boolean;
    /**
     * Additive: true only while the server's dedicated, generated-vCard iMessage command is live.
     * The `send-contact` action assembles vCard 3.0 from structured fields; RCS contact cards remain
     * independently gated by `rcs`. Always emitted as a boolean; an old server that predates it
     * reads as `undefined` (falsy) on the client.
     */
    supports_send_contact: boolean;
    /**
     * Additive: true when the server can read/modify the signed-in iMessage account — the
     * `icloud/account` endpoints (Apple ID, display name, and the send-from alias picker),
     * which require the Private-API helper. Emitted as `enablePrivateApi` (the endpoints only
     * work when the helper is present). The app gates the Settings "iMessage Account" row on
     * this. An old server that predates it reads as `undefined` (falsy) on the client.
     */
    supports_icloud_account: boolean;
    /**
     * Additive: true when the Google Messages RCS/SMS bridge is enabled and this server build can
     * launch its sidecar. The app gates RCS-chat visibility on this capability. Omitted when the
     * server predates the flag — a client reads it as `undefined` (falsy), byte-identical to before
     * for old servers.
     */
    rcs?: boolean;
    /**
     * Additive: true when the server accepts client error-report uploads (POST /api/v1/error-reports)
     * and writes categorized logs to disk (config `errorLogIngestionEnabled`). The app gates uploads
     * on this. Omitted when the server predates the flag — a client reads it as `undefined` (falsy),
     * byte-identical to before for old servers.
     */
    supports_error_log_upload?: boolean;
    /**
     * Additive: true when the server emits Apple's Messages screening flags — `ChatV1.isFiltered`
     * and `MessageV1.isSpam` (config `exposeAppleScreening`, off by default). When false or omitted
     * the fields are never sent, so a client must not read their absence as "not filtered".
     */
    supports_apple_screening?: boolean;
    /**
     * Additive: the live state behind the per-feature `supports_*` switches. App and server ship
     * together, so a client derives what it may offer from these facts and the chat's own shape.
     */
    capabilities?: ServerCapabilitiesV1;
}

export interface ServerCapabilitiesV1 {
    imessage: {
        /** The Messages helper is admitted and connected right now. */
        helper: boolean;
        /** `helper`, and the attachment staging folder is usable (file, voice, contact, location sends). */
        files: boolean;
        /** `helper`, the helper is a build with the group/emoji/part commands, and the owner enabled them. */
        extended: boolean;
    };
    rcs: {
        /** The operator enabled RCS and its sidecar can run. */
        available: boolean;
        /** Current pairing epoch; null while RCS is not durably paired. */
        epoch: string | null;
        /** Exact send-attempt correlation survives a server restart. */
        send_attempt_ownership: boolean;
    };
}

/** One phone number on a {@link ContactCardV1}. `label` (e.g. "cell", "home", "work") is optional. */
export interface ContactPhoneV1 {
    number: string;
    label?: string;
}

/** One email address on a {@link ContactCardV1}. `label` (e.g. "home", "work") is optional. */
export interface ContactEmailV1 {
    address: string;
    label?: string;
}

/**
 * The structured contact the `send-contact` action accepts (POST /api/v1/message/contact). The
 * server turns these fields into a standards-correct vCard 3.0 and sends it as an attachment, so
 * the client never has to build a .vcf itself. Every field is optional and presence-driven, but a
 * valid request carries at least one of a name (`firstName`/`lastName`), `organization`, a phone,
 * or an email — the server rejects an empty contact with a 400.
 */
export interface ContactCardV1 {
    firstName?: string;
    lastName?: string;
    organization?: string;
    phones?: ContactPhoneV1[];
    emails?: ContactEmailV1[];
}

/**
 * The v1 scheduled-message wire shape returned by the scheduled-message operations.
 * The persisted record carries additional bookkeeping (createdAt, error), but only
 * these fields are part of the frozen wire contract.
 */
/** How a scheduled message repeats. Absent/`once` = fire a single time. */
export interface ScheduleV1 {
    type: "once" | "recurring";
    /** For `recurring`: how many `intervalType` units between sends (>= 1). */
    interval?: number;
    intervalType?: "hourly" | "daily" | "weekly" | "monthly" | "yearly";
}

export interface ScheduledMessageV1 {
    id: string;
    chatGuid: string;
    text: string;
    /** When to send (next occurrence for a recurring message), Unix ms. */
    scheduledFor: number;
    status: string;
    /** Recurrence; omitted for a plain one-time send. */
    schedule?: ScheduleV1;
    /** Optional send fidelity carried through to the actual send. */
    subject?: string | null;
    method?: string | null;
    effectId?: string | null;
    selectedMessageGuid?: string | null;
    partIndex?: number | null;
    /** When it was last sent (Unix ms); null until the first send. */
    sentAt?: number | null;
    /**
     * Additive (#557): the file name of an attached file, so a client can show "📎 photo.jpg".
     * Present only for a scheduled message that carries an attachment; the bytes are never on the
     * wire (the server holds them and sends the file when the message fires). Omitted otherwise.
     */
    attachmentName?: string | null;
    error?: string;
}

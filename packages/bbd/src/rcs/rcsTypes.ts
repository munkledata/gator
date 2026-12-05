/**
 * The sidecar's normalized JSON shapes — the stable contract the `gator-rcs` Go
 * daemon (`packages/rcs-sidecar/normalize.go`) emits over its loopback HTTP API and
 * `GET /events` NDJSON stream. Mirrored here as TS interfaces so the parser, cache
 * store, and mapping module share ONE definition. Keep field-for-field aligned with
 * the Go `NormConversation` / `NormMessage` / `NormAttachment` structs.
 */

/** One row of `GET /conversations` and one `kind:"conversation"`/`ready` payload. */
export interface RcsSidecarConversation {
    conversationID: string;
    /** Opaque pairing generation captured with this result. */
    providerEpoch?: string;
    /** "SMS" | "RCS" | "UNKNOWN" — carried as-is; ingestion does NOT filter on it. */
    type: string;
    name: string;
    /** Other participants (self excluded), each a display name or formatted number. */
    participants: string[];
    isGroup: boolean;
    lastMessageSnippet: string;
    lastMessageTimestampMs: number;
    unread: boolean;
    /**
     * The phone's own id for this conversation's newest message. THE PRIMARY GAP SIGNAL —
     * comparing it against the stored watermark is what lets the reconciler sweep one
     * conversation instead of paging all of them. Optional because an older sidecar does not
     * send it; the reconciler then falls back to the timestamp and logs the degradation.
     */
    latestMessageID?: string;
    /** Conversation-level status enum (ACTIVE / ARCHIVED / SPAM_FOLDER / …). */
    status?: string;
}

/**
 * One emoji reaction currently on a message (sidecar `NormReaction`). The sidecar emits a
 * FULL current-state snapshot per message line — one entry per (emoji, participant) — NOT
 * add/remove deltas: a removed reaction simply disappears from the next message's list. The
 * listener diffs successive snapshots (see {@link diffReactions}) to synthesize add/remove
 * reaction events. `sender` is the raw participant identifier the sidecar carries (a
 * formatted number/id — NOT resolved to "me"; see the self-detection note in RcsListener).
 */
export interface RcsSidecarReaction {
    emoji: string;
    sender: string;
}

/** One media part of a message. `mediaID`+`decryptionKey` fetch the bytes in Prompt 6. */
export interface RcsSidecarAttachment {
    mediaID: string;
    /**
     * Google's id for this part of the message (ActionMessageID). It is expected to stay the same
     * when Google later gives the part a new mediaID (upstream proves this only for received media),
     * so the cache keeps one picture per part. Absent when Google sent none, or from an older sidecar.
     */
    partID?: string;
    mimeType: string;
    fileName: string;
    /** Omitted (0) by the sidecar when unknown. */
    sizeBytes?: number;
    /** std-base64; sent in the bounded `POST /media/{mediaID}` body. Absent for SMS. */
    decryptionKey?: string;
    /**
     * Set only by the cache, when Google replaced this part's media: the mediaID the part was first
     * seen with, which names the attachment to clients. mediaID stays the one to download.
     */
    publicMediaID?: string;
}

/** One row of `GET /conversations/{id}/messages` and one `kind:"message"` event payload. */
export interface RcsSidecarMessage {
    messageID: string;
    conversationID: string;
    /** Opaque pairing generation captured with this result/event. */
    providerEpoch?: string;
    /** Display name, formatted number, or "me" — the sidecar's `senderOf`. */
    sender: string;
    senderIsMe: boolean;
    text: string;
    timestampMs: number;
    /** "SMS" | "MMS" | "RCS". */
    type: string;
    /** Google's id of the message this one answers inline; absent when it is not a reply. */
    replyToMessageID?: string;
    /** Collapsed status: sending|sent|delivered|read|failed|received. */
    status: string;
    /**
     * The raw libgm MessageStatusType name, or its number when the helper's library does not know
     * it. An outgoing value (`OUTGOING_…`, or a number from 1 to 99) makes the frame ours, and sweeps
     * skip `MESSAGE_DELETED`.
     */
    statusRaw: string;
    /**
     * The opaque tmpID a frame carries, if any. Current BBD versions send a UUID, the shape the
     * native app uses, and keep the attempt envelope it stands for (the app's `tempGuid` plus a
     * server-owned physical-attempt id) in rcs.db. Google echoes it on its copy of our message (Gator
     * 2.0.51), so that copy is matched back to the exact optimistic send (see
     * RcsCacheStore.mintOutboundTmpId and {@link RcsListener}). Gator 2.0.31 to 2.0.50 sent a short
     * Google-shaped id (`tmp_` and 12 digits), which Google never echoed; earlier versions sent the
     * envelope itself, and older ones the tempGuid directly. Absent on inbound and some later
     * status-only updates.
     */
    tmpID?: string;
    /** Paired-phone identity stamped atomically by the sidecar on live message events. */
    phoneID?: string;
    /** True for backfilled history frames on the event path. */
    isOld: boolean;
    attachments: RcsSidecarAttachment[];
    /**
     * The message's CURRENT reaction set (a full snapshot, not a delta). Present on the
     * `/events` `message` line (Prompt 9); optional because the cache read path
     * (`rowToMessage`) leaves it undefined — reactions are relayed live, not re-served here.
     */
    reactions?: RcsSidecarReaction[];
}

/**
 * A cache read may add the safe, decoded v2 ownership triple. The opaque sidecar `tmpID` is never
 * restored onto this shape, so callers cannot accidentally serialize it to an API or fanout DTO.
 */
export interface CachedRcsSidecarMessage extends RcsSidecarMessage {
    outboundAttempt?: {
        tempGuid: string;
        attemptGuid: string;
        clientAttemptGeneration: number;
    };
}

/** `GET /conversations/{id}/messages` response: messages oldest→newest + an opaque next cursor. */
export interface RcsMessagesPage {
    messages: RcsSidecarMessage[];
    /** Opaque pairing generation captured before this page read began. */
    providerEpoch: string;
    /** Opaque; absent when there are no older pages. */
    cursor?: string;
    /**
     * The phone's own count for this conversation. DIAGNOSTIC ONLY — it includes message types
     * this bridge deliberately drops, so `stored < totalMessages` is expected and healthy. It is
     * nonetheless the only instrument that can answer "how much does the phone still hold?".
     */
    totalMessages?: number;
}

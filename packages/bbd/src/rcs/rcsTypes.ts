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
    /** "SMS" | "RCS" | "UNKNOWN" — carried as-is; ingestion does NOT filter on it. */
    type: string;
    name: string;
    /** Other participants (self excluded), each a display name or formatted number. */
    participants: string[];
    isGroup: boolean;
    lastMessageSnippet: string;
    lastMessageTimestampMs: number;
    unread: boolean;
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
    mimeType: string;
    fileName: string;
    /** Omitted (0) by the sidecar when unknown. */
    sizeBytes?: number;
    /** std-base64; required to download+decrypt via `GET /media/{mediaID}?key=`. Absent for SMS. */
    decryptionKey?: string;
}

/** One row of `GET /conversations/{id}/messages` and one `kind:"message"` event payload. */
export interface RcsSidecarMessage {
    messageID: string;
    conversationID: string;
    /** Display name, formatted number, or "me" — the sidecar's `senderOf`. */
    sender: string;
    senderIsMe: boolean;
    text: string;
    timestampMs: number;
    /** "SMS" | "MMS" | "RCS". */
    type: string;
    /** Collapsed status: sending|sent|delivered|read|failed|received. */
    status: string;
    /** The raw libgm MessageStatusType name (diagnostics only). */
    statusRaw: string;
    /**
     * The client tmpID libgm echoes back on OUTBOUND (from-me) frames — the app's `tempGuid`,
     * the same token we passed to `/send{,-media}`. Lets a `failed` frame be matched back to the
     * app's optimistic bubble (see {@link RcsListener}). Absent on inbound frames, and may be
     * absent on later status-only updates of a message.
     */
    tmpID?: string;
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

/** `GET /conversations/{id}/messages` response: messages oldest→newest + an opaque next cursor. */
export interface RcsMessagesPage {
    messages: RcsSidecarMessage[];
    /** Opaque; absent when there are no older pages. */
    cursor?: string;
}

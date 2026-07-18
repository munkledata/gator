import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import type { Logger } from "../core/logger";
import type { PrivateApiTransport } from "../private-api/PrivateApiTransport";
import type { AppleScriptFallback } from "./appleScriptFallback";

export interface SendTextInput {
    chatGuid: string;
    text?: string;
    subject?: string;
    /** Screen/bubble effect id (e.g. "com.apple.MobileSMS.expressivesend.impact"). */
    effectId?: string;
    /** GUID of the message being replied to (threaded reply). */
    selectedMessageGuid?: string;
    /** Part index of the replied-to message (for multi-part messages). */
    partIndex?: number;
    /** Run data-detector (link/date) scanning on the text. */
    ddScan?: boolean;
    /** Client-supplied correlation id, echoed back for optimistic-send matching. */
    tempGuid?: string;
    /** Serialized attributed body for rich text (passed through to the helper). */
    attributedBody?: unknown;
    /**
     * Explicit transport choice (the dashboard/scheduler send-method selector):
     *  - `"private-api"` — require the helper; error if it isn't connected (no silent downgrade).
     *  - `"apple-script"` — force the AppleScript/GUI-scripting path (plain text only), even if
     *    the helper is available.
     *  - unset — the default: prefer the Private API, fall back to AppleScript when disconnected.
     */
    method?: "private-api" | "apple-script";
}

export interface SendAttachmentInput {
    chatGuid: string;
    /** File name (used for the on-disk temp name and the attachment name). */
    name: string;
    /** Base64-encoded file bytes. */
    dataBase64: string;
    isAudioMessage?: boolean;
    subject?: string;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
    tempGuid?: string;
}

/** Like {@link SendAttachmentInput}, but the bytes are already on disk at `filePath`. */
export interface SendAttachmentFileInput {
    chatGuid: string;
    /** Absolute path to the file to send (owned by the caller). */
    filePath: string;
    /** Attachment/display name. */
    name: string;
    isAudioMessage?: boolean;
    subject?: string;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
    tempGuid?: string;
}

/** One rendered part of a `send-multipart` message: a text run, optionally an @mention. */
export interface MultipartPart {
    /** Index of the source part this run belongs to (0 for a single-body message). */
    partIndex: number;
    /** The literal text of this run. */
    text: string;
    /** When present + non-empty, the run renders as an @mention of this handle address. */
    mention?: string;
}

export interface SendMultipartInput {
    chatGuid: string;
    /** The ordered text/mention runs the helper stitches into one message. */
    parts: MultipartPart[];
    /** Client-supplied correlation id, echoed back for optimistic-send matching. */
    tempGuid?: string;
    /** GUID of the message being replied to (threaded reply). */
    selectedMessageGuid?: string;
    /** Screen/bubble effect id. */
    effectId?: string;
}

export interface SendReactionInput {
    chatGuid: string;
    messageGuid: string;
    /**
     * Classic tapback name ("love"/"-love", "like", "dislike", "laugh", "emphasize",
     * "question", …) or the emoji-tapback selector "emoji"/"-emoji" (macOS 15+). When an
     * emoji tapback, pass the glyph in {@link emoji}.
     */
    reactionType: string;
    /**
     * The emoji glyph for an arbitrary-emoji tapback (macOS 15 / iOS 18+). Presence routes
     * the helper to the emoji-tapback factory (associated_message_type 2006/3006); omit for
     * classic tapbacks.
     */
    emoji?: string;
    /** Message part to react to (multi-part messages); defaults to 0. */
    partIndex?: number;
}

export interface SendResult {
    /** The real message GUID when sent via the Private API (the ack); absent on the AppleScript path. */
    guid?: string;
    viaPrivateApi: boolean;
}

/**
 * The single send entry point, replacing the legacy fork scattered across
 * `actions.ts` and `outgoingMessageManager`. Prefers the Private API (full
 * fidelity + a real GUID ack) and falls back to AppleScript only for plain text
 * when the helper isn't injected. Fidelity features (reactions, effects, edits)
 * require the Private API and error clearly without it — no silent GUI-scripting.
 */
export class MessageSender {
    readonly #transport: PrivateApiTransport;
    readonly #fallback: AppleScriptFallback;
    readonly #logger: Logger;

    constructor(transport: PrivateApiTransport, fallback: AppleScriptFallback, logger: Logger) {
        this.#transport = transport;
        this.#fallback = fallback;
        this.#logger = logger.child({ component: "MessageSender" });
    }

    async sendText(input: SendTextInput): Promise<SendResult> {
        // Honor an explicit transport choice (the send-method selector). Forcing AppleScript sends
        // plain text via GUI scripting even when the helper is up; forcing the Private API errors
        // clearly rather than silently downgrading to plain text. Unset = prefer PA, fall back.
        const forceAppleScript = input.method === "apple-script";
        const forcePrivateApi = input.method === "private-api";

        if (forcePrivateApi && !this.#transport.isConnected()) {
            throw new Error('"send-message" requires the Private API (helper not connected)');
        }
        if (!forceAppleScript && this.#transport.isConnected()) {
            const res = await this.#transport.send({
                action: "send-message",
                data: compact({
                    chatGuid: input.chatGuid,
                    message: input.text ?? "",
                    subject: input.subject,
                    effectId: input.effectId,
                    selectedMessageGuid: input.selectedMessageGuid,
                    partIndex: input.partIndex,
                    ddScan: input.ddScan,
                    tempGuid: input.tempGuid,
                    attributedBody: input.attributedBody
                })
            });
            if (res.error) throw new Error(res.error);
            return { guid: res.identifier, viaPrivateApi: true };
        }
        // Fidelity fields (effects, replies, attributed text, subject) need the Private
        // API; the AppleScript fallback can only send plain text.
        this.#logger.debug(
            forceAppleScript
                ? "send-method forced AppleScript; sending plain text only"
                : "helper not connected; using AppleScript fallback (plain text only)"
        );
        await this.#fallback.sendText({ chatGuid: input.chatGuid, text: input.text });
        return { viaPrivateApi: false };
    }

    /**
     * Send a multi-part message via the Private API — the path that renders @mentions. Each part is
     * a text run; a run carrying a non-empty `mention` (the mentioned handle's address) is rendered
     * as an @mention by the helper's `send-multipart` command. Returns the same {@link SendResult}
     * ack shape as {@link sendText}'s Private-API path. Mentions are a Private-API-only fidelity
     * feature, so there is no AppleScript fallback — it errors cleanly when the helper isn't connected.
     */
    async sendMultipart(input: SendMultipartInput): Promise<SendResult> {
        return this.#privateApi(
            "send-multipart",
            compact({
                chatGuid: input.chatGuid,
                parts: input.parts,
                tempGuid: input.tempGuid,
                selectedMessageGuid: input.selectedMessageGuid,
                effectId: input.effectId
            })
        );
    }

    /**
     * Send a file as an attachment via the Private API. The bytes arrive base64-encoded
     * over the JSON API; we materialize them to a temp file the helper can read, then
     * remove it once the send is acked. Restores the attachment-send capability the fork
     * had dropped entirely.
     */
    async sendAttachment(input: SendAttachmentInput): Promise<SendResult> {
        // Base64 transport (legacy JSON path): materialize the bytes to a temp file and send by
        // path, then clean up. Large files should use the streamed multipart route, which calls
        // sendAttachmentFile directly with an already-on-disk file so nothing is held in memory.
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gator-att-"));
        const safeName = path.basename(input.name || "attachment");
        const filePath = path.join(dir, safeName);
        await fs.writeFile(filePath, Buffer.from(input.dataBase64, "base64"));
        try {
            return await this.sendAttachmentFile({
                chatGuid: input.chatGuid,
                filePath,
                name: safeName,
                isAudioMessage: input.isAudioMessage,
                subject: input.subject,
                effectId: input.effectId,
                selectedMessageGuid: input.selectedMessageGuid,
                partIndex: input.partIndex,
                tempGuid: input.tempGuid
            });
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    }

    /**
     * Send an attachment that is ALREADY on disk — the caller owns the file's lifecycle. Used by
     * the streamed multipart upload route so a large video is piped to a temp file and sent by
     * path, never buffered in memory as base64 (restoring original BlueBubbles' large-file
     * behavior). The Private API helper reads the bytes from `attachmentPath`.
     */
    async sendAttachmentFile(input: SendAttachmentFileInput): Promise<SendResult> {
        if (!this.#transport.isConnected()) {
            throw new Error('"send-attachment" requires the Private API (helper not connected)');
        }
        const safeName = path.basename(input.name || "attachment");
        const res = await this.#transport.send({
            action: "send-attachment",
            data: compact({
                chatGuid: input.chatGuid,
                // The BlueBubbles helper reads the attachment path from `filePath` (not
                // `attachmentPath`) — sending the wrong key gave it nil → NSURL crash.
                filePath: input.filePath,
                attachmentName: safeName,
                isAudioMessage: input.isAudioMessage ?? false,
                subject: input.subject,
                effectId: input.effectId,
                selectedMessageGuid: input.selectedMessageGuid,
                partIndex: input.partIndex,
                tempGuid: input.tempGuid
            })
        });
        if (res.error) throw new Error(res.error);
        return { guid: res.identifier, viaPrivateApi: true };
    }

    async sendReaction(input: SendReactionInput): Promise<SendResult> {
        return this.#privateApi("send-reaction", compact({
            chatGuid: input.chatGuid,
            // The dylib's reaction handler keys off `selectedMessageGuid` + `partIndex`
            // (not `messageGuid`) — sending `messageGuid` here silently no-op'd tapbacks.
            selectedMessageGuid: input.messageGuid,
            partIndex: input.partIndex ?? 0,
            reactionType: input.reactionType,
            // Only present for emoji tapbacks; the helper routes on this to the emoji factory.
            reactionEmoji: input.emoji
        }));
    }

    /**
     * Create a new chat with the given addresses and send an initial message. The helper
     * builds the IMChat via IMChatRegistry, sends the message, and returns the new chat's
     * GUID (not just the message ack) so the client can open the thread. Requires the
     * Private API — there's no AppleScript path for starting a brand-new conversation.
     */
    async createChat(input: { addresses: string[]; service?: string; message: string }): Promise<{ guid: string }> {
        if (!this.#transport.isConnected()) {
            throw new Error('"new-chat" requires the Private API (helper not connected)');
        }
        const res = await this.#transport.send({
            action: "create-chat",
            data: compact({
                addresses: input.addresses,
                service: input.service ?? "iMessage",
                // The helper reads the initial message text under `message` (same key send uses).
                message: input.message
            })
        });
        if (res.error) throw new Error(res.error);
        const guid = res.data?.["chatGuid"];
        if (typeof guid !== "string" || guid.length === 0) {
            throw new Error("create-chat: helper returned no chat guid");
        }
        return { guid };
    }

    async setTyping(chatGuid: string, isTyping: boolean): Promise<void> {
        await this.#privateApi(isTyping ? "start-typing" : "stop-typing", { chatGuid });
    }

    // ── Group management (Private API only — the helper drives IMChat directly) ──────────
    // The helper acks these with just the transaction id (no chat back), so callers read the
    // updated chat from chat.db (which lags the action slightly; the app re-syncs authoritatively).

    /** Rename a group chat's display name. Helper: `set-display-name` {chatGuid, newName}. */
    async renameChat(chatGuid: string, newName: string): Promise<void> {
        await this.#privateApi("set-display-name", { chatGuid, newName });
    }

    /** Add a participant by address. Helper: `add-participant` {chatGuid, address}. */
    async addParticipant(chatGuid: string, address: string): Promise<void> {
        await this.#privateApi("add-participant", { chatGuid, address });
    }

    /** Remove a participant by address. Helper: `remove-participant` {chatGuid, address}. */
    async removeParticipant(chatGuid: string, address: string): Promise<void> {
        await this.#privateApi("remove-participant", { chatGuid, address });
    }

    /** Leave a group chat. Helper: `leave-chat` {chatGuid}. */
    async leaveChat(chatGuid: string): Promise<void> {
        await this.#privateApi("leave-chat", { chatGuid });
    }

    /**
     * Set or remove a group chat's photo. Helper: `update-group-photo` {chatGuid, filePath}. The
     * image must already be on disk at `filePath` (an absolute path the sandboxed helper can read) —
     * the caller owns that file's lifecycle (materialize + cleanup), mirroring `sendAttachmentFile`.
     * An empty/absent `filePath` REMOVES the current photo.
     */
    async setGroupPhoto(chatGuid: string, filePath?: string): Promise<SendResult> {
        return this.#privateApi("update-group-photo", { chatGuid, filePath: filePath ?? "" });
    }

    async markRead(chatGuid: string): Promise<void> {
        await this.#privateApi("mark-chat-read", { chatGuid });
    }

    /** Mark a chat UNread. Helper: `mark-chat-unread` {chatGuid} — the mirror of mark-chat-read. */
    async markUnread(chatGuid: string): Promise<void> {
        await this.#privateApi("mark-chat-unread", { chatGuid });
    }

    /**
     * Permanently delete an entire chat from Messages. Helper: `delete-chat` {chatGuid}.
     * DESTRUCTIVE and Private-API-only — no AppleScript path, no undo. The helper deletes the
     * IMChat; the removal lands in chat.db, which the app re-syncs authoritatively.
     */
    async deleteChat(chatGuid: string): Promise<void> {
        await this.#privateApi("delete-chat", { chatGuid });
    }

    /**
     * Delete a single message from a conversation. Helper: `delete-message`
     * {chatGuid, messageGuid, partIndex}. DESTRUCTIVE and Private-API-only. Distinct from
     * {@link unsendMessage} (which RETRACTS a recently-sent message for everyone); this removes the
     * message locally. NOTE: the bundled helper dylib's support for this command is UNVERIFIED — if
     * it lacks it, the helper's error surfaces to the caller rather than a silent success.
     */
    async deleteMessage(input: { chatGuid: string; messageGuid: string; partIndex?: number }): Promise<void> {
        await this.#privateApi("delete-message", {
            chatGuid: input.chatGuid,
            messageGuid: input.messageGuid,
            partIndex: input.partIndex ?? 0
        });
    }

    async editMessage(input: {
        chatGuid: string;
        messageGuid: string;
        editedText: string;
        backwardsCompatText?: string;
        partIndex?: number;
    }): Promise<SendResult> {
        return this.#privateApi("edit-message", {
            chatGuid: input.chatGuid,
            messageGuid: input.messageGuid,
            editedMessage: input.editedText,
            backwardsCompatibilityMessage: input.backwardsCompatText ?? input.editedText,
            partIndex: input.partIndex ?? 0
        });
    }

    async unsendMessage(input: { chatGuid: string; messageGuid: string; partIndex?: number }): Promise<void> {
        await this.#privateApi("unsend-message", {
            chatGuid: input.chatGuid,
            messageGuid: input.messageGuid,
            partIndex: input.partIndex ?? 0
        });
    }

    /**
     * Ask the injected helper whether `address` is reachable over iMessage (an IDS
     * availability query — the same check Messages runs while composing). The helper
     * expects `{ address, aliasType }` where `aliasType: "phone"` routes through
     * IDSCopyIDForPhoneNumber and anything else through IDSCopyIDForEmailAddress, so
     * we derive it from the address shape. It replies `{ transactionId, available }`
     * with `available` as a TOP-LEVEL sibling (not nested under `data`), which the
     * transport surfaces via `TransportResponse.extra`.
     */
    async checkIMessageAvailability(address: string): Promise<boolean> {
        const action = "check-imessage-availability";
        if (!this.#transport.isConnected()) {
            throw new Error(`"${action}" requires the Private API (helper not connected)`);
        }
        const aliasType = address.includes("@") ? "email" : "phone";
        const res = await this.#transport.send({ action, data: { address, aliasType } });
        if (res.error) throw new Error(res.error);
        const raw = res.extra?.["available"] ?? res.data?.["available"];
        // Normalize: NSNumber bools serialize as true/false, but tolerate 1/0 too.
        return raw === true || raw === 1;
    }

    /** Shared Private-API call: requires the helper, surfaces errors, returns the GUID ack. */
    async #privateApi(action: string, data: Record<string, unknown>): Promise<SendResult> {
        if (!this.#transport.isConnected()) {
            throw new Error(`"${action}" requires the Private API (helper not connected)`);
        }
        const res = await this.#transport.send({ action, data });
        if (res.error) throw new Error(res.error);
        return { guid: res.identifier, viaPrivateApi: true };
    }

    /**
     * Read the signed-in iMessage/iCloud account: Apple ID, display name, the active
     * send-from alias, and the phone/email aliases (incl. the Apple-vetted subset the
     * user may send from). The helper replies with the account dict nested under `data`,
     * so it surfaces via `TransportResponse.data` (snake_case keys: apple_id/account_name/
     * active_alias/aliases/vetted_aliases[{Alias}]/login_status_message). Returned RAW —
     * the icloud operation normalizes it to the app's camelCase `AccountInfo` shape.
     */
    async getAccountInfo(): Promise<Record<string, unknown>> {
        const action = "get-account-info";
        if (!this.#transport.isConnected()) {
            throw new Error(`"${action}" requires the Private API (helper not connected)`);
        }
        const res = await this.#transport.send({ action, data: {} });
        if (res.error) throw new Error(res.error);
        return (res.data ?? res.extra ?? {}) as Record<string, unknown>;
    }

    /**
     * Set which Apple-vetted alias new iMessage chats are sent FROM. The helper action is
     * `modify-active-alias` with `{ alias }`; the reply carries no meaningful payload (just
     * an ack), so we surface only success/failure. Callers should validate `alias` against
     * the account's vetted aliases first — the icloud operation does.
     */
    async setActiveAlias(alias: string): Promise<void> {
        const action = "modify-active-alias";
        if (!this.#transport.isConnected()) {
            throw new Error(`"${action}" requires the Private API (helper not connected)`);
        }
        const res = await this.#transport.send({ action, data: { alias } });
        if (res.error) throw new Error(res.error);
    }
}

/** Drop undefined keys so optional fidelity fields aren't sent as nulls to the helper. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

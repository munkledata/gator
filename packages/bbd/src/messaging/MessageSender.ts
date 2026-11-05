import path from "node:path";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    privateApiDispatchMayHaveOccurred,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../private-api/PrivateApiTransport";
import type { AppleScriptFallback } from "./appleScriptFallback";
import { OsascriptError } from "./OsascriptRunner";
import { IMessageNewChatUnavailableError, type IMessageNewChatCreator } from "../private-api/IMessageNewChatCreator";
import type { IMessageAttachmentUploader } from "../private-api/IMessageAttachmentUploader";
import type { IMessageVoiceUploader } from "../private-api/IMessageVoiceUploader";
import { IMessageReactionUnavailableError, type IMessageReactionSender } from "../private-api/IMessageReactionSender";
import {
    IMessageContactOutcomeUnknownError,
    IMessageContactUnavailableError,
    type IMessageContactSender
} from "../private-api/IMessageContactSender";
import { IMessageReplyUnavailableError, type IMessageReplySender } from "../private-api/IMessageReplySender";
import {
    IMessageLocationOutcomeUnknownError,
    IMessageLocationUnavailableError,
    type IMessageLocationSender
} from "../private-api/IMessageLocationSender";
import type { IMessageRestoredSenders } from "../private-api/IMessageRestoredSenders";
import { IMessageRestoredSendOutcomeUnknownError, restoredChatKind } from "../private-api/IMessageRestoredFeatures";

/** A non-Private-API send command ran, but its acknowledgement did not prove the outcome. */
export class MessageDispatchError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message, { cause });
        this.name = "MessageDispatchError";
    }
}

/**
 * A fallback send that provably never reached Messages: osascript exited on its own with an error
 * before any send command ran, or could not be started at all. Nothing was sent, so the same
 * request (and its tempGuid) may be retried. The executor publishes it as a retryable 503 through
 * the send-message operation's declared `imessage_text_not_sent` contract.
 */
export class MessageNotDispatchedError extends Error {
    readonly status = 503;
    readonly type = "imessage_text_not_sent";
    readonly retryable = true;

    constructor(message: string, cause?: unknown) {
        super(message, { cause });
        this.name = "MessageNotDispatchedError";
    }
}

/** True only when a failed send may already have performed its external side effect. */
export function messageDispatchMayHaveOccurred(error: unknown): boolean {
    return (
        error instanceof MessageDispatchError ||
        error instanceof IMessageContactOutcomeUnknownError ||
        error instanceof IMessageLocationOutcomeUnknownError ||
        error instanceof IMessageRestoredSendOutcomeUnknownError ||
        privateApiDispatchMayHaveOccurred(error)
    );
}

function unknownDispatchError(error: unknown): MessageDispatchError {
    if (error instanceof MessageDispatchError) return error;
    return new MessageDispatchError(error instanceof Error ? error.message : String(error), error);
}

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
    /** Positive app-owned retry generation used only by the RCS transport. */
    clientAttemptGeneration?: number;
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

function requiresPrivateApiTextFidelity(input: Readonly<SendTextInput>): boolean {
    return (
        input.subject !== undefined ||
        input.effectId !== undefined ||
        input.selectedMessageGuid !== undefined ||
        input.partIndex !== undefined ||
        input.ddScan === true ||
        input.attributedBody !== undefined
    );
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
    /** Positive app-owned retry generation used only by the RCS transport. */
    clientAttemptGeneration?: number;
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
    /** Positive app-owned retry generation used only by the RCS transport. */
    clientAttemptGeneration?: number;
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
    /** Part of the replied-to message targeted by this threaded reply. */
    partIndex?: number;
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
    /** Server-owned UUID for the admitted RCS physical attempt; omitted for iMessage/legacy results. */
    attemptGuid?: string;
    /** App-owned retry generation round-tripped by an RCS acknowledgement. */
    clientAttemptGeneration?: number;
}

/** A securely staged legacy JSON attachment whose lifecycle outlives the helper acknowledgement. */
export interface AttachmentStagingLease {
    readonly filePath: string;
    /** Re-check the staged folder and mark it handed off before the helper can observe the path. */
    prepareForHandoff(): Promise<void>;
    /** Keep the path for imagent's asynchronous copy; cleanup is owned by the staging sweeper. */
    preserve(): Promise<void>;
    /** Remove a path that was proven not to have been dispatched. */
    discard(): Promise<void>;
}

export interface AttachmentStager {
    stage(name: string, data: Buffer): Promise<AttachmentStagingLease>;
}

/**
 * The single send entry point, replacing the legacy fork scattered across
 * `actions.ts` and `outgoingMessageManager`. Production uses AppleScript for plain text because the
 * Private API transport is retired. Retained fidelity calls fail closed instead of silently sending
 * a downgraded message.
 */
export class MessageSender {
    readonly #transport: PrivateApiTransport;
    readonly #fallback: AppleScriptFallback;
    readonly #logger: Logger;
    readonly #attachmentStager?: AttachmentStager;
    readonly #newChatCreator?: IMessageNewChatCreator;
    readonly #narrowAttachmentUploader?: IMessageAttachmentUploader;
    readonly #narrowVoiceUploader?: IMessageVoiceUploader;
    readonly #narrowReactionSender?: IMessageReactionSender;
    readonly #narrowContactSender?: IMessageContactSender;
    readonly #narrowReplySender?: IMessageReplySender;
    readonly #narrowLocationSender?: IMessageLocationSender;
    readonly #restored?: IMessageRestoredSenders;

    constructor(
        transport: PrivateApiTransport,
        fallback: AppleScriptFallback,
        logger: Logger,
        attachmentStager?: AttachmentStager,
        newChatCreator?: IMessageNewChatCreator,
        narrowAttachmentUploader?: IMessageAttachmentUploader,
        narrowReactionSender?: IMessageReactionSender,
        narrowVoiceUploader?: IMessageVoiceUploader,
        narrowContactSender?: IMessageContactSender,
        narrowReplySender?: IMessageReplySender,
        narrowLocationSender?: IMessageLocationSender,
        restored?: IMessageRestoredSenders
    ) {
        this.#transport = transport;
        this.#fallback = fallback;
        this.#logger = logger.child({ component: "MessageSender" });
        this.#attachmentStager = attachmentStager;
        this.#newChatCreator = newChatCreator;
        this.#narrowAttachmentUploader = narrowAttachmentUploader;
        this.#narrowReactionSender = narrowReactionSender;
        this.#narrowVoiceUploader = narrowVoiceUploader;
        this.#narrowContactSender = narrowContactSender;
        this.#narrowReplySender = narrowReplySender;
        this.#narrowLocationSender = narrowLocationSender;
        this.#restored = restored;
    }

    /** FP-006 senders and gate, for routes that admit group/part/emoji/subject/multi-file sends. */
    get restored(): IMessageRestoredSenders | undefined {
        return this.#restored;
    }

    async sendText(input: SendTextInput): Promise<SendResult> {
        // Retain the historical selector shape while enforcing the current plain-text-only fallback.
        const forceAppleScript = input.method === "apple-script";
        const forcePrivateApi = input.method === "private-api";
        const privateApiConnected = this.#transport.isConnected();

        if (forcePrivateApi && !privateApiConnected) {
            throw new Error('"send-message" requires the Private API (helper not connected)');
        }
        if ((forceAppleScript || !privateApiConnected) && requiresPrivateApiTextFidelity(input)) {
            throw new Error('"send-message" fidelity requires the retired Private API');
        }
        if (!forceAppleScript && privateApiConnected) {
            const res = await this.#dispatchPrivateApi({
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
            if (res.error) throw new MessageDispatchError(res.error);
            return { guid: res.identifier, viaPrivateApi: true };
        }
        // The guard above proves this fallback is plain text only.
        this.#logger.debug(
            forceAppleScript
                ? "message-sender: fallback selected; method=apple-script; reason=explicit"
                : "message-sender: fallback selected; method=apple-script; reason=helper-unavailable"
        );
        try {
            await this.#fallback.sendText({ chatGuid: input.chatGuid, text: input.text });
        } catch (error) {
            // osascript's exit status tells a script that failed before Messages acted (nothing was
            // sent) from a timeout after the send command was issued (the send may have happened).
            // Only the timeout, or an unclassified failure, keeps the uncertain-outcome rule.
            if (error instanceof OsascriptError && error.kind !== "timeout") {
                throw new MessageNotDispatchedError(error.message, error);
            }
            throw unknownDispatchError(error);
        }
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
                partIndex: input.partIndex,
                effectId: input.effectId
            })
        );
    }

    /**
     * Send a file as an attachment via the Private API. The bytes arrive base64-encoded over the
     * legacy JSON API and are materialized through the same bounded staging lifecycle as multipart
     * uploads; after a crash the age-based sweep removes what is left. A helper acknowledgement is
     * only a handoff: imagent reads the path asynchronously, so success and outcome-unknown failures
     * must preserve it.
     */
    async sendAttachment(input: SendAttachmentInput): Promise<SendResult> {
        if (!this.#attachmentStager) {
            throw new Error("secure attachment staging is unavailable");
        }
        const safeName = path.basename(input.name || "attachment");
        const staged = await this.#attachmentStager.stage(safeName, Buffer.from(input.dataBase64, "base64"));
        let preserve = false;
        try {
            // The folder is re-checked and marked handed off before the helper sees the path. From
            // here on a crash leaves a folder that only the age-based sweep deletes, never one
            // deleted while imagent may still need it.
            await staged.prepareForHandoff();
            try {
                const result = await this.sendAttachmentFile({
                    chatGuid: input.chatGuid,
                    filePath: staged.filePath,
                    name: safeName,
                    isAudioMessage: input.isAudioMessage,
                    subject: input.subject,
                    effectId: input.effectId,
                    selectedMessageGuid: input.selectedMessageGuid,
                    partIndex: input.partIndex,
                    tempGuid: input.tempGuid
                });
                preserve = true;
                await staged
                    .preserve()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: attachment cleanup registration failed; dispatch=acknowledged; ${formatSafeErrorMetadata(error)}`
                        )
                    );
                return result;
            } catch (error) {
                if (messageDispatchMayHaveOccurred(error)) {
                    preserve = true;
                    await staged
                        .preserve()
                        .catch(cleanupError =>
                            this.#logger.warn(
                                `message-sender: attachment cleanup registration failed; dispatch=outcome-unknown; ${formatSafeErrorMetadata(cleanupError)}`
                            )
                        );
                }
                throw error;
            }
        } finally {
            if (!preserve) {
                // Cleanup is best-effort and may never replace the dispatch classification. A folder
                // that cannot be removed now is left for the age-based sweep, which deletes it once it
                // passes its safety check.
                await staged
                    .discard()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: staged attachment discard failed; dispatch=not-dispatched; ${formatSafeErrorMetadata(error)}`
                        )
                    );
            }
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
        const res = await this.#dispatchPrivateApi({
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
        if (res.error) throw new MessageDispatchError(res.error);
        return { guid: res.identifier, viaPrivateApi: true };
    }

    /** The streamed route's narrowly gated attachment helper command. Never used by legacy JSON sends. */
    canSendNarrowAttachment(): boolean {
        return this.#narrowAttachmentUploader?.isConnected() === true;
    }

    async sendNarrowAttachmentFile(input: {
        chatGuid: string;
        filePath: string;
        message?: string;
    }): Promise<SendResult> {
        if (!this.#narrowAttachmentUploader?.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage attachment helper is unavailable");
        }
        const res = await this.#narrowAttachmentUploader.sendAttachment(input);
        if (res.error) throw new MessageDispatchError("send-attachment: helper did not acknowledge the message");
        const guid = res.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            throw new MessageDispatchError("send-attachment: helper returned no message guid");
        }
        return { guid, viaPrivateApi: true };
    }

    /** Stage one generated vCard and hand it only to the fixed contact-card helper command. */
    async sendNarrowContact(input: { chatGuid: string; name: string; data: Buffer }): Promise<SendResult> {
        if (!this.#attachmentStager) {
            throw new PrivateApiTransportError("not_dispatched", "secure contact staging is unavailable");
        }
        const safeName = path.basename(input.name || "contact.vcf");
        const staged = await this.#attachmentStager.stage(safeName, input.data);
        let preserve = false;
        try {
            await staged.prepareForHandoff();
            try {
                const result = await this.sendNarrowContactFile({
                    chatGuid: input.chatGuid,
                    filePath: staged.filePath
                });
                preserve = true;
                await staged
                    .preserve()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: contact cleanup registration failed; dispatch=acknowledged; ${formatSafeErrorMetadata(error)}`
                        )
                    );
                return result;
            } catch (error) {
                if (messageDispatchMayHaveOccurred(error)) {
                    preserve = true;
                    await staged
                        .preserve()
                        .catch(cleanupError =>
                            this.#logger.warn(
                                `message-sender: contact cleanup registration failed; dispatch=outcome-unknown; ${formatSafeErrorMetadata(cleanupError)}`
                            )
                        );
                }
                throw error;
            }
        } finally {
            if (!preserve) {
                await staged
                    .discard()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: staged contact discard failed; dispatch=not-dispatched; ${formatSafeErrorMetadata(error)}`
                        )
                    );
            }
        }
    }

    canSendNarrowContact(): boolean {
        return this.#narrowContactSender?.isConnected() === true;
    }

    async sendNarrowContactFile(input: { chatGuid: string; filePath: string }): Promise<SendResult> {
        const groupContact = this.#restored?.groupContact;
        if (restoredChatKind(input.chatGuid) === "group" && groupContact?.isConnected() === true) {
            // FP-006 group card: its sender owns the exact reply and dispatch-state handling.
            return { ...(await groupContact.sendContact(input)), viaPrivateApi: true };
        }
        if (!this.#narrowContactSender?.isConnected()) {
            throw new IMessageContactUnavailableError();
        }
        let res;
        try {
            res = await this.#narrowContactSender.sendContact(input);
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageContactUnavailableError();
            }
            throw new IMessageContactOutcomeUnknownError(error);
        }
        if (res.error) throw new IMessageContactOutcomeUnknownError();
        const guid = res.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            throw new IMessageContactOutcomeUnknownError();
        }
        return { guid, viaPrivateApi: true };
    }

    /** Stage one server-generated location card for only the fixed location helper command. */
    async sendNarrowLocation(input: { chatGuid: string; name: string; data: Buffer }): Promise<SendResult> {
        if (!this.#attachmentStager) {
            throw new PrivateApiTransportError("not_dispatched", "secure location staging is unavailable");
        }
        const safeName = path.basename(input.name);
        const staged = await this.#attachmentStager.stage(safeName, input.data);
        let preserve = false;
        try {
            await staged.prepareForHandoff();
            try {
                const result = await this.sendNarrowLocationFile({
                    chatGuid: input.chatGuid,
                    filePath: staged.filePath
                });
                preserve = true;
                await staged
                    .preserve()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: location cleanup registration failed; dispatch=acknowledged; ${formatSafeErrorMetadata(error)}`
                        )
                    );
                return result;
            } catch (error) {
                if (messageDispatchMayHaveOccurred(error)) {
                    preserve = true;
                    await staged
                        .preserve()
                        .catch(cleanupError =>
                            this.#logger.warn(
                                `message-sender: location cleanup registration failed; dispatch=outcome-unknown; ${formatSafeErrorMetadata(cleanupError)}`
                            )
                        );
                }
                throw error;
            }
        } finally {
            if (!preserve) {
                await staged
                    .discard()
                    .catch(error =>
                        this.#logger.warn(
                            `message-sender: staged location discard failed; dispatch=not-dispatched; ${formatSafeErrorMetadata(error)}`
                        )
                    );
            }
        }
    }

    canSendNarrowLocation(): boolean {
        return this.#narrowLocationSender?.isConnected() === true;
    }

    async sendNarrowLocationFile(input: { chatGuid: string; filePath: string }): Promise<SendResult> {
        const groupLocation = this.#restored?.groupLocation;
        if (restoredChatKind(input.chatGuid) === "group" && groupLocation?.isConnected() === true) {
            return { ...(await groupLocation.sendLocation(input)), viaPrivateApi: true };
        }
        if (!this.#narrowLocationSender?.isConnected()) {
            throw new IMessageLocationUnavailableError();
        }
        let response;
        try {
            response = await this.#narrowLocationSender.sendLocation(input);
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageLocationUnavailableError();
            }
            throw new IMessageLocationOutcomeUnknownError(error);
        }
        if (response.error) {
            if (response.extra?.["dispatchState"] === "not_dispatched") {
                throw new IMessageLocationUnavailableError();
            }
            throw new IMessageLocationOutcomeUnknownError();
        }
        const guid = response.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            guid.trim() !== guid ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            throw new IMessageLocationOutcomeUnknownError();
        }
        return { guid, viaPrivateApi: true };
    }

    canSendNarrowReply(): boolean {
        return this.#narrowReplySender?.isConnected() === true;
    }

    async sendNarrowReply(input: {
        chatGuid: string;
        messageGuid: string;
        partIndex: number;
        text: string;
    }): Promise<SendResult> {
        const partReply = this.#restored?.partReply;
        // FP-006: a group or part-N reply goes to its own command only while its switches are on;
        // otherwise the reviewed one-to-one sender refuses it unchanged.
        if (partReply?.canSend(input) === true) {
            const sent = await partReply.sendPartReply(input);
            return { guid: sent.guid, viaPrivateApi: true };
        }
        if (!this.#narrowReplySender?.isConnected()) throw new IMessageReplyUnavailableError();
        let res;
        try {
            res = await this.#narrowReplySender.sendReply(input);
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageReplyUnavailableError();
            }
            throw unknownDispatchError(error);
        }
        if (res.error) throw new MessageDispatchError("send-narrow-reply: helper did not acknowledge the reply");
        const guid = res.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            guid.trim() !== guid ||
            guid === input.messageGuid ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            throw new MessageDispatchError("send-narrow-reply: helper returned no new message guid");
        }
        return { guid, viaPrivateApi: true };
    }

    canSendNarrowVoice(): boolean {
        return this.#narrowVoiceUploader?.isConnected() === true;
    }

    async sendNarrowVoiceFile(input: { chatGuid: string; filePath: string }): Promise<SendResult> {
        if (!this.#narrowVoiceUploader?.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage voice helper is unavailable");
        }
        const res = await this.#narrowVoiceUploader.sendVoice(input);
        if (res.error) throw new MessageDispatchError("send-attachment: helper did not acknowledge the voice message");
        const guid = res.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            throw new MessageDispatchError("send-attachment: helper returned no voice message guid");
        }
        return { guid, viaPrivateApi: true };
    }

    async sendReaction(input: SendReactionInput): Promise<SendResult> {
        const tapback = this.#restored?.tapback;
        // FP-006: group, emoji and part-N tapbacks go to their own command only while every switch
        // the request needs is on. Otherwise the reviewed command below refuses them unchanged.
        if (tapback?.canSend(input) === true) {
            const sent = await tapback.sendTapback({
                chatGuid: input.chatGuid,
                messageGuid: input.messageGuid,
                partIndex: input.partIndex ?? 0,
                reactionType: input.reactionType,
                ...(input.emoji === undefined ? {} : { emoji: input.emoji })
            });
            return { guid: sent.guid, viaPrivateApi: true };
        }
        // Off or disconnected: nothing was dispatched, reported as a typed, retryable 503.
        if (!this.#narrowReactionSender?.isConnected()) throw new IMessageReactionUnavailableError();
        const res = await this.#narrowReactionSender.sendReaction({
            chatGuid: input.chatGuid,
            messageGuid: input.messageGuid,
            reactionType: input.reactionType,
            partIndex: input.partIndex ?? -1,
            emoji: input.emoji
        });
        if (res.error) throw new MessageDispatchError("send-narrow-reaction: helper did not acknowledge the reaction");
        const guid = res.identifier;
        if (
            typeof guid !== "string" ||
            guid.trim().length === 0 ||
            guid.trim() !== guid ||
            guid === input.messageGuid ||
            Buffer.byteLength(guid, "utf8") > 1024 ||
            Buffer.from(guid, "utf8").toString("utf8") !== guid
        ) {
            // The helper may already have dispatched: an empty/stale acknowledgement must not be
            // retried or presented as a proven non-send.
            throw new MessageDispatchError("send-narrow-reaction: helper returned no new reaction guid");
        }
        return { guid, viaPrivateApi: true };
    }

    /**
     * Create a new chat with the given addresses and send an initial message. The helper
     * builds the IMChat via IMChatRegistry, sends the message, and returns the new chat's
     * GUID (not just the message ack) so the client can open the thread. Requires the
     * Private API — there's no AppleScript path for starting a brand-new conversation.
     */
    async createChat(input: {
        addresses: string[];
        service?: string;
        message: string;
        tempGuid?: string;
    }): Promise<{ guid: string }> {
        if (!(this.#newChatCreator?.isConnected() ?? this.#transport.isConnected())) {
            throw new IMessageNewChatUnavailableError();
        }
        const res = this.#newChatCreator
            ? await this.#dispatchNewChat(input)
            : await this.#dispatchPrivateApi({
                  action: "create-chat",
                  data: compact({
                      addresses: input.addresses,
                      service: input.service ?? "iMessage",
                      // The helper reads the initial message text under `message` (same key send uses).
                      message: input.message,
                      tempGuid: input.tempGuid
                  })
              });
        if (res.error) throw new MessageDispatchError(res.error);
        const guid = res.data?.["chatGuid"];
        const narrowGuidValid =
            typeof guid === "string" &&
            guid.length <= 4096 &&
            ((guid.startsWith("iMessage;-;") && guid.length > "iMessage;-;".length) ||
                (input.addresses.length === 1 && guid === `any;-;${input.addresses[0]}`));
        if (typeof guid !== "string" || guid.length === 0 || (this.#newChatCreator !== undefined && !narrowGuidValid)) {
            // The helper processed create-chat but its acknowledgement is incomplete; creating or
            // sending may already have happened, so a same-key retry must fail closed.
            throw new MessageDispatchError("create-chat: helper returned no chat guid");
        }
        return { guid };
    }

    async setTyping(chatGuid: string, isTyping: boolean): Promise<void> {
        await this.#privateApi(isTyping ? "start-typing" : "stop-typing", { chatGuid });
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

    /** Shared Private-API call: requires the helper, surfaces errors, returns the GUID ack. */
    async #privateApi(action: string, data: Record<string, unknown>): Promise<SendResult> {
        if (!this.#transport.isConnected()) {
            throw new Error(`"${action}" requires the Private API (helper not connected)`);
        }
        const res = await this.#dispatchPrivateApi({ action, data });
        if (res.error) throw new MessageDispatchError(res.error);
        return { guid: res.identifier, viaPrivateApi: true };
    }

    async #dispatchPrivateApi(request: TransportRequest): Promise<TransportResponse> {
        try {
            return await this.#transport.send(request);
        } catch (error) {
            // The real transport identifies its pre-dispatch race explicitly. An untyped injected
            // transport error happened after this method attempted dispatch, so treat it as unknown.
            if (error instanceof PrivateApiTransportError) throw error;
            throw unknownDispatchError(error);
        }
    }

    async #dispatchNewChat(input: {
        addresses: string[];
        service?: string;
        message: string;
        tempGuid?: string;
    }): Promise<TransportResponse> {
        try {
            return await this.#newChatCreator!.createChat(input);
        } catch (error) {
            if (error instanceof PrivateApiTransportError) throw error;
            throw unknownDispatchError(error);
        }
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
        return res.data ?? res.extra ?? {};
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

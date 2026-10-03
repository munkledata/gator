import fs from "node:fs/promises";
import path from "node:path";
import type { PrivateApiTransport, TransportResponse } from "./PrivateApiTransport";
import { PrivateApiTransportError } from "./PrivateApiTransport";

/** This first attachment slice is deliberately smaller than the retained multipart limit. */
export const IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const IMESSAGE_ATTACHMENT_CAPTION_MAX_UTF8_BYTES = 65_536;
const STAGED_DIRECTORY_NAME = /^gator-upload-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface IMessageAttachmentUploadRequest {
    chatGuid: string;
    filePath: string;
    /** Plain caption in the same iMessage; absent for the attachment-only command. */
    message?: string;
}

/** Fixed-command capability; callers cannot select a generic helper action. */
export interface IMessageAttachmentUploader {
    isConnected(): boolean;
    sendAttachment(input: IMessageAttachmentUploadRequest): Promise<TransportResponse>;
}

export class HelperIMessageAttachmentUploader implements IMessageAttachmentUploader {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;
    readonly #captionEnabled: boolean;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        stagingRoot: string,
        captionEnabled = false
    ) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
        this.#captionEnabled = captionEnabled;
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendAttachment(input: IMessageAttachmentUploadRequest): Promise<TransportResponse> {
        const invalid = () => new PrivateApiTransportError("not_dispatched", "iMessage attachment input is invalid");
        if (
            typeof input.chatGuid !== "string" ||
            // eslint-disable-next-line no-control-regex -- Explicitly reject forbidden control bytes at this boundary.
            !/^(?:iMessage|any);-;[^\u0000\r\n]+$/.test(input.chatGuid) ||
            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
            typeof input.filePath !== "string" ||
            !path.isAbsolute(input.filePath) ||
            path.resolve(input.filePath) !== input.filePath ||
            (input.message !== undefined &&
                (!this.#captionEnabled ||
                    typeof input.message !== "string" ||
                    input.message.trim().length === 0 ||
                    Buffer.byteLength(input.message, "utf8") > IMESSAGE_ATTACHMENT_CAPTION_MAX_UTF8_BYTES ||
                    Buffer.from(input.message, "utf8").toString("utf8") !== input.message))
        )
            throw invalid();
        const stagedDirectory = path.dirname(input.filePath);
        if (!STAGED_DIRECTORY_NAME.test(path.basename(stagedDirectory))) throw invalid();
        try {
            const [canonicalRoot, canonicalFile, file] = await Promise.all([
                fs.realpath(this.#stagingRoot),
                fs.realpath(input.filePath),
                fs.lstat(input.filePath)
            ]);
            if (
                path.dirname(stagedDirectory) !== canonicalRoot ||
                canonicalFile !== input.filePath ||
                !file.isFile() ||
                file.isSymbolicLink() ||
                file.nlink !== 1 ||
                file.size <= 0 ||
                file.size > IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES
            )
                throw invalid();
        } catch {
            throw invalid();
        }
        if (!this.#transport.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage attachment helper is unavailable");
        }
        return this.#transport.send({
            action: "send-attachment",
            data: {
                chatGuid: input.chatGuid,
                filePath: input.filePath,
                ...(input.message === undefined ? {} : { message: input.message })
            }
        });
    }
}

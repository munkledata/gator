import fs from "node:fs/promises";
import path from "node:path";
import type { PrivateApiTransport, TransportResponse } from "./PrivateApiTransport";
import { PrivateApiTransportError } from "./PrivateApiTransport";
import { IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES } from "./IMessageAttachmentUploader";

const STAGED_DIRECTORY_NAME = /^gator-upload-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface IMessageVoiceUploader {
    isConnected(): boolean;
    sendVoice(input: { chatGuid: string; filePath: string }): Promise<TransportResponse>;
}

/** Fixed, audio-only helper command; neither callers nor multipart fields choose its action or flags. */
export class HelperIMessageVoiceUploader implements IMessageVoiceUploader {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, stagingRoot: string) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendVoice(input: { chatGuid: string; filePath: string }): Promise<TransportResponse> {
        const invalid = () => new PrivateApiTransportError("not_dispatched", "iMessage voice input is invalid");
        if (
            input == null ||
            typeof input.chatGuid !== "string" ||
            Object.keys(input).sort().join(",") !== "chatGuid,filePath" ||
            !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
            input.chatGuid.includes("\0") ||
            input.chatGuid.includes("\r") ||
            input.chatGuid.includes("\n") ||
            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
            Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid ||
            typeof input.filePath !== "string" ||
            !path.isAbsolute(input.filePath) ||
            path.resolve(input.filePath) !== input.filePath ||
            path.extname(input.filePath).toLowerCase() !== ".m4a"
        ) throw invalid();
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
            ) throw invalid();
            const handle = await fs.open(input.filePath, "r");
            try {
                const signature = Buffer.alloc(12);
                const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
                if (bytesRead < 12 || signature.toString("ascii", 4, 8) !== "ftyp") throw invalid();
            } finally {
                await handle.close();
            }
        } catch {
            throw invalid();
        }
        if (!this.#transport.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage voice helper is unavailable");
        }
        return this.#transport.send({
            action: "send-attachment",
            data: { chatGuid: input.chatGuid, filePath: input.filePath, isAudioMessage: true }
        });
    }
}

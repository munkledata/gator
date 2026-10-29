import fs from "node:fs/promises";
import path from "node:path";
import type { PrivateApiTransport, TransportResponse } from "./PrivateApiTransport";
import { PrivateApiTransportError } from "./PrivateApiTransport";

export const IMESSAGE_CONTACT_MAX_BYTES = 64 * 1024;
export const IMESSAGE_CONTACT_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const STAGED_DIRECTORY_NAME = /^gator-upload-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTACT_PROPERTY = /^(?:N:|FN:|ORG:|TEL;TYPE=[A-Z0-9]+:|EMAIL;TYPE=[A-Z0-9]+:)/;

export interface IMessageContactRequest {
    chatGuid: string;
    filePath: string;
}

export class IMessageContactUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_contact_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage contact cards are temporarily unavailable");
        this.name = "IMessageContactUnavailableError";
    }
}

/** A contact command crossed its dispatch boundary without a trustworthy message acknowledgement. */
export class IMessageContactOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_contact_outcome_unknown";
    readonly retryable = false;

    constructor(cause?: unknown) {
        super("The iMessage contact-card outcome is unknown; this request was not sent again", { cause });
        this.name = "IMessageContactOutcomeUnknownError";
    }
}

/** Fixed contact-card command; callers cannot select a helper action or attachment options. */
export interface IMessageContactSender {
    isConnected(): boolean;
    sendContact(input: IMessageContactRequest): Promise<TransportResponse>;
}

export function isCanonicalGeneratedVCard(bytes: Buffer): boolean {
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\0")) return false;
    if (
        !text.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\n") ||
        !text.endsWith("\r\nEND:VCARD\r\n") ||
        text.split("BEGIN:VCARD").length !== 2 ||
        text.split("END:VCARD").length !== 2
    ) {
        return false;
    }
    const withoutCrlf = text.replaceAll("\r\n", "");
    // eslint-disable-next-line no-control-regex -- Explicitly reject forbidden control bytes at this boundary.
    if (withoutCrlf.includes("\r") || withoutCrlf.includes("\n") || /[\u0000-\u001f\u007f-\u009f]/u.test(withoutCrlf)) {
        return false;
    }

    const lines = text.split("\r\n");
    if (lines.length < 6 || lines.at(-1) !== "" || lines.at(-2) !== "END:VCARD") return false;
    let sawN = false;
    let sawFormattedName = false;
    let previousWasProperty = false;
    for (const line of lines.slice(2, -2)) {
        if (line.startsWith(" ")) {
            if (!previousWasProperty || line.length === 1) return false;
            continue;
        }
        previousWasProperty = CONTACT_PROPERTY.test(line);
        if (!previousWasProperty) return false;
        if (line.startsWith("N:")) {
            if (sawN) return false;
            sawN = true;
        } else if (line.startsWith("FN:")) {
            if (sawFormattedName) return false;
            sawFormattedName = true;
        }
    }
    return sawN && sawFormattedName;
}

/** Validates the server-owned staged vCard before invoking the dedicated helper action. */
export class HelperIMessageContactSender implements IMessageContactSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, stagingRoot: string) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendContact(input: IMessageContactRequest): Promise<TransportResponse> {
        const invalid = () => new PrivateApiTransportError("not_dispatched", "iMessage contact input is invalid");
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,filePath" ||
            typeof input.chatGuid !== "string" ||
            !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
            input.chatGuid.includes("\0") ||
            input.chatGuid.includes("\r") ||
            input.chatGuid.includes("\n") ||
            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
            Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid ||
            typeof input.filePath !== "string" ||
            !path.isAbsolute(input.filePath) ||
            path.resolve(input.filePath) !== input.filePath ||
            path.extname(input.filePath).toLowerCase() !== ".vcf"
        ) {
            throw invalid();
        }
        const stagedDirectory = path.dirname(input.filePath);
        if (!STAGED_DIRECTORY_NAME.test(path.basename(stagedDirectory))) throw invalid();
        try {
            const ownerUid = process.getuid?.();
            if (ownerUid === undefined) throw invalid();
            const [canonicalRoot, canonicalDirectory, canonicalFile, directory, file] = await Promise.all([
                fs.realpath(this.#stagingRoot),
                fs.realpath(stagedDirectory),
                fs.realpath(input.filePath),
                fs.lstat(stagedDirectory),
                fs.lstat(input.filePath)
            ]);
            if (
                path.dirname(stagedDirectory) !== canonicalRoot ||
                canonicalDirectory !== stagedDirectory ||
                canonicalFile !== input.filePath ||
                !directory.isDirectory() ||
                directory.isSymbolicLink() ||
                directory.uid !== ownerUid ||
                (directory.mode & 0o077) !== 0 ||
                !file.isFile() ||
                file.isSymbolicLink() ||
                file.uid !== ownerUid ||
                (file.mode & 0o077) !== 0 ||
                file.nlink !== 1 ||
                file.size <= 0 ||
                file.size > IMESSAGE_CONTACT_MAX_BYTES
            ) {
                throw invalid();
            }
            const bytes = await fs.readFile(input.filePath);
            if (bytes.length !== file.size || !isCanonicalGeneratedVCard(bytes)) throw invalid();
        } catch {
            throw invalid();
        }
        if (!this.#transport.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage contact helper is unavailable");
        }
        return this.#transport.send({
            action: "send-narrow-contact",
            data: { chatGuid: input.chatGuid, filePath: input.filePath }
        });
    }
}

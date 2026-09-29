import fs from "node:fs/promises";
import path from "node:path";
import { parseCanonicalVLocation, VLOCATION_FILE_NAME } from "../messaging/vlocation";
import type { PrivateApiTransport, TransportResponse } from "./PrivateApiTransport";
import { PrivateApiTransportError } from "./PrivateApiTransport";

export const IMESSAGE_LOCATION_MAX_BYTES = 1024;
export const IMESSAGE_LOCATION_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const STAGED_DIRECTORY_NAME = /^gator-upload-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface IMessageLocationRequest {
    chatGuid: string;
    filePath: string;
}

export class IMessageLocationUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_location_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage location sharing is temporarily unavailable");
        this.name = "IMessageLocationUnavailableError";
    }
}

/** A location command crossed its dispatch boundary without a trustworthy acknowledgement. */
export class IMessageLocationOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_location_outcome_unknown";
    readonly retryable = false;

    constructor(cause?: unknown) {
        super("The iMessage location outcome is unknown; this request was not sent again", { cause });
        this.name = "IMessageLocationOutcomeUnknownError";
    }
}

/** Fixed location-card command; callers cannot select a helper action or supply attachment bytes. */
export interface IMessageLocationSender {
    isConnected(): boolean;
    sendLocation(input: IMessageLocationRequest): Promise<TransportResponse>;
}

/** Validate the server-owned staged card before invoking the dedicated native helper action. */
export class HelperIMessageLocationSender implements IMessageLocationSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, stagingRoot: string) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendLocation(input: IMessageLocationRequest): Promise<TransportResponse> {
        const invalid = () => new PrivateApiTransportError("not_dispatched", "iMessage location input is invalid");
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
            path.basename(input.filePath) !== VLOCATION_FILE_NAME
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
                file.size > IMESSAGE_LOCATION_MAX_BYTES
            ) {
                throw invalid();
            }
            const bytes = await fs.readFile(input.filePath);
            const text = bytes.toString("utf8");
            if (
                bytes.length !== file.size ||
                !Buffer.from(text, "utf8").equals(bytes) ||
                parseCanonicalVLocation(text) === null
            ) {
                throw invalid();
            }
        } catch {
            throw invalid();
        }

        if (!this.#transport.isConnected()) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage location helper is unavailable");
        }
        return this.#transport.send({
            action: "send-narrow-location",
            data: { chatGuid: input.chatGuid, filePath: input.filePath }
        });
    }
}

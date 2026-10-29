import fs from "node:fs/promises";
import path from "node:path";
import { parseCanonicalVLocation, VLOCATION_FILE_NAME } from "../messaging/vlocation";
import { PrivateApiGroupTargetRefusedError, type PrivateApiTransport } from "./PrivateApiTransport";
import {
    IMESSAGE_LOCATION_MAX_BYTES,
    IMessageLocationOutcomeUnknownError,
    IMessageLocationUnavailableError,
    type IMessageLocationRequest
} from "./IMessageLocationSender";
import {
    assertOwnedStagedUpload,
    dispatchRestoredCommand,
    restoredChatKind,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/** FP-006 "send-narrow-group-location": the exact server-generated location card to an iMessage group. */
export interface IMessageGroupLocationSender {
    isConnected(): boolean;
    sendLocation(input: IMessageLocationRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupLocationSender implements IMessageGroupLocationSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        stagingRoot: string,
        gate: IMessageRestoredFeatureGate
    ) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_location") && this.#transport.isConnected();
    }

    async sendLocation(input: IMessageLocationRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,filePath" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            typeof input.filePath !== "string" ||
            path.basename(input.filePath) !== VLOCATION_FILE_NAME
        ) {
            throw new IMessageLocationUnavailableError();
        }
        try {
            const size = await assertOwnedStagedUpload(this.#stagingRoot, input.filePath, IMESSAGE_LOCATION_MAX_BYTES);
            const bytes = await fs.readFile(input.filePath);
            const text = bytes.toString("utf8");
            if (
                bytes.length !== size ||
                !Buffer.from(text, "utf8").equals(bytes) ||
                parseCanonicalVLocation(text) === null
            ) {
                throw new Error("invalid location card");
            }
        } catch {
            throw new IMessageLocationUnavailableError();
        }
        if (!this.isConnected()) throw new IMessageLocationUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            { action: "send-narrow-group-location", data: { chatGuid: input.chatGuid, filePath: input.filePath } },
            15_000,
            input.chatGuid
        );
        if (reply.kind === "sent") return { guid: reply.identifier };
        // M1: nothing was sent; the location route answers its own 400 invalid-target error for this.
        if (reply.kind === "invalid_target") throw new PrivateApiGroupTargetRefusedError();
        if (reply.kind === "refused" || reply.kind === "unavailable") throw new IMessageLocationUnavailableError();
        throw new IMessageLocationOutcomeUnknownError();
    }
}

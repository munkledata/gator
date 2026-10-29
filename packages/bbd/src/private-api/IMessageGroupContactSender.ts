import fs from "node:fs/promises";
import path from "node:path";
import { PrivateApiGroupTargetRefusedError, type PrivateApiTransport } from "./PrivateApiTransport";
import {
    IMESSAGE_CONTACT_MAX_BYTES,
    IMessageContactOutcomeUnknownError,
    IMessageContactUnavailableError,
    isCanonicalGeneratedVCard,
    type IMessageContactRequest
} from "./IMessageContactSender";
import {
    assertOwnedStagedUpload,
    dispatchRestoredCommand,
    restoredChatKind,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/** FP-006 "send-narrow-group-contact": one server-generated vCard to a proven existing iMessage group. */
export interface IMessageGroupContactSender {
    isConnected(): boolean;
    sendContact(input: IMessageContactRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupContactSender implements IMessageGroupContactSender {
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
        return this.#gate.isEnabled("supports_imessage_group_contact") && this.#transport.isConnected();
    }

    async sendContact(input: IMessageContactRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,filePath" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            typeof input.filePath !== "string" ||
            path.extname(input.filePath).toLowerCase() !== ".vcf"
        ) {
            throw new IMessageContactUnavailableError();
        }
        try {
            const size = await assertOwnedStagedUpload(this.#stagingRoot, input.filePath, IMESSAGE_CONTACT_MAX_BYTES);
            const bytes = await fs.readFile(input.filePath);
            if (bytes.length !== size || !isCanonicalGeneratedVCard(bytes)) throw new Error("invalid vCard");
        } catch {
            throw new IMessageContactUnavailableError();
        }
        if (!this.isConnected()) throw new IMessageContactUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            { action: "send-narrow-group-contact", data: { chatGuid: input.chatGuid, filePath: input.filePath } },
            15_000,
            input.chatGuid
        );
        if (reply.kind === "sent") return { guid: reply.identifier };
        // M1: nothing was sent; the contact route answers its own 400 invalid-target error for this.
        if (reply.kind === "invalid_target") throw new PrivateApiGroupTargetRefusedError();
        if (reply.kind === "refused" || reply.kind === "unavailable") throw new IMessageContactUnavailableError();
        throw new IMessageContactOutcomeUnknownError();
    }
}

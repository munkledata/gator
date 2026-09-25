import { z } from "zod";
import { RCS_TEMP_GUID_MAX_BYTES } from "@bluebubbles/protocol";
import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

const E164AddressSchema = z.string().regex(/^\+[1-9][0-9]{1,14}$/);
const EmailAddressSchema = z.string().max(254).email();
const MAX_INITIAL_MESSAGE_BYTES = 64 * 1024;

/** Only a one-to-one iMessage chat with one plain initial message is admitted. */
export const IMessageNewChatInputSchema = z
    .object({
        addresses: z.tuple([z.union([E164AddressSchema, EmailAddressSchema])]),
        service: z.literal("iMessage"),
        message: z
            .string()
            .min(1)
            .refine(value => value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= MAX_INITIAL_MESSAGE_BYTES),
        tempGuid: z
            .string()
            .min(1)
            .refine(
                value =>
                    value.trim().length > 0 &&
                    Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
                    Buffer.from(value, "utf8").toString("utf8") === value
            )
    })
    .strict();

export type IMessageNewChatInput = z.infer<typeof IMessageNewChatInputSchema>;

/** The write path is disabled or disconnected; no helper command was dispatched. */
export class IMessageNewChatUnavailableError extends PrivateApiTransportError {
    readonly status = 503;
    readonly type = "imessage_new_chat_unavailable";
    readonly retryable = true;

    constructor() {
        super("not_dispatched", "iMessage new-chat helper is temporarily unavailable");
        this.name = "IMessageNewChatUnavailableError";
    }
}

export interface IMessageNewChatRequest {
    addresses: string[];
    service?: string;
    message: string;
    tempGuid?: string;
}

/** No generic helper action selector is exposed to the sender. */
export interface IMessageNewChatCreator {
    isConnected(): boolean;
    createChat(input: IMessageNewChatRequest): Promise<TransportResponse>;
}

/** A fixed-command view of the authenticated Messages socket. */
export class HelperIMessageNewChatCreator implements IMessageNewChatCreator {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">) {
        this.#transport = transport;
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async createChat(input: IMessageNewChatRequest): Promise<TransportResponse> {
        const parsed = IMessageNewChatInputSchema.safeParse(input);
        if (!parsed.success) {
            throw new PrivateApiTransportError("not_dispatched", "one-to-one iMessage new-chat input is invalid");
        }
        if (!this.#transport.isConnected()) {
            throw new IMessageNewChatUnavailableError();
        }
        const { addresses, service, message, tempGuid } = parsed.data;
        return this.#transport.send({
            action: "create-chat",
            data: { addresses, service, message, tempGuid }
        });
    }
}

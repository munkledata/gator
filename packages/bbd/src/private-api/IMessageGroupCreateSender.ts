import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";
import { restoredChatKind, type IMessageRestoredFeatureGate } from "./IMessageRestoredFeatures";
import { isValidIMessageGroupParticipantAddress } from "./IMessageGroupParticipantAdder";
import { isValidIMessageTextAcknowledgement, isValidIMessageTextMessage } from "./IMessageTextSender";

export const IMESSAGE_GROUP_CREATE_MIN_ADDRESSES = 2;
export const IMESSAGE_GROUP_CREATE_MAX_ADDRESSES = 32;
export const IMESSAGE_GROUP_CREATE_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * The helper resolves every address, finds or makes the group, proves it, reads its roster back and
 * then sends, so this waits as long as the one-to-one create-chat command does (the transport's
 * 30-second default) rather than the 5 seconds a single send gets.
 */
const GROUP_CREATE_TIMEOUT_MS = 30_000;
const HELPER_OUTCOME_UNKNOWN_ERROR = "group create dispatch outcome unknown";
/** The helper could not resolve one address on the active iMessage account; nothing was sent. */
const HELPER_ADDRESS_UNAVAILABLE_ERROR = "group create address is unavailable";

const addressIdentity = (address: string): string =>
    address.includes("@") ? `email:${address.toLowerCase()}` : `phone:${address}`;

/**
 * 2-32 canonical addresses (E.164 phone numbers or emails, the participant commands' rule), no
 * person twice (emails compared without case), in JavaScript's default sort order. The helper
 * checks the same roster rule, so an out-of-order list is refused here instead of there.
 */
export function isValidIMessageGroupCreateAddresses(value: unknown): value is string[] {
    if (
        !Array.isArray(value) ||
        value.length < IMESSAGE_GROUP_CREATE_MIN_ADDRESSES ||
        value.length > IMESSAGE_GROUP_CREATE_MAX_ADDRESSES ||
        !value.every(isValidIMessageGroupParticipantAddress)
    ) {
        return false;
    }
    if (new Set(value.map(addressIdentity)).size !== value.length) return false;
    const sorted = [...value].sort();
    return sorted.every((address, index) => address === value[index]);
}

export interface IMessageGroupCreateRequest {
    addresses: string[];
    message: string;
}

export interface IMessageGroupCreateResult {
    /** The group's canonical chat GUID, as Messages stores it. */
    guid: string;
    /** The exact first message's native GUID. */
    messageGuid: string;
    /** True when a group with exactly these people already existed and was reused. */
    existing: boolean;
}

export class IMessageGroupCreateInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_create_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group members or first message are invalid");
        this.name = "IMessageGroupCreateInvalidTargetError";
    }
}

export class IMessageGroupCreateUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_create_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group creation is temporarily unavailable");
        this.name = "IMessageGroupCreateUnavailableError";
    }
}

export class IMessageGroupCreateRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_create_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group creation was rejected");
        this.name = "IMessageGroupCreateRejectedError";
    }
}

/** Deliberately says which kind of problem it is and never which address: no address is echoed. */
export class IMessageGroupCreateRecipientUnavailableError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_create_recipient_unavailable";
    readonly retryable = false;

    constructor() {
        super("At least one requested person cannot receive iMessage");
        this.name = "IMessageGroupCreateRecipientUnavailableError";
    }
}

export class IMessageGroupCreateOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_create_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group may have been created and its first message sent; the outcome is unknown");
        this.name = "IMessageGroupCreateOutcomeUnknownError";
    }
}

/** Errors that prove nothing was sent; every other failure is treated as a possible send. */
export function isDefiniteGroupCreateRefusal(error: unknown): boolean {
    return (
        error instanceof IMessageGroupCreateInvalidTargetError ||
        error instanceof IMessageGroupCreateUnavailableError ||
        error instanceof IMessageGroupCreateRejectedError ||
        error instanceof IMessageGroupCreateRecipientUnavailableError
    );
}

/**
 * FP-006 "create-narrow-imessage-group". The helper reuses a group that has exactly these people
 * (as Messages does) or makes one, proves it, and sends the one plain first message. It answers
 * `{identifier: <group GUID>, messageGuid, existing}`, or `{error, dispatchState}` with
 * "not_dispatched" (nothing was sent) or "outcome_unknown". The server must first prove every
 * address is iMessage-reachable; the route does that with check-imessage-availability.
 */
export interface IMessageGroupCreateSender {
    isConnected(): boolean;
    createGroup(input: IMessageGroupCreateRequest): Promise<IMessageGroupCreateResult>;
}

function refusalFor(response: TransportResponse): Error {
    const state = response.extra?.["dispatchState"];
    if (state === "outcome_unknown" || response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
        return new IMessageGroupCreateOutcomeUnknownError();
    }
    // A refusal with an unrecognized state is not proof that nothing was sent.
    if (state !== undefined && state !== "not_dispatched") return new IMessageGroupCreateOutcomeUnknownError();
    if (response.error === HELPER_ADDRESS_UNAVAILABLE_ERROR) return new IMessageGroupCreateRecipientUnavailableError();
    return new IMessageGroupCreateRejectedError();
}

export class HelperIMessageGroupCreateSender implements IMessageGroupCreateSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_create") && this.#transport.isConnected();
    }

    async createGroup(input: IMessageGroupCreateRequest): Promise<IMessageGroupCreateResult> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "addresses,message" ||
            !isValidIMessageGroupCreateAddresses(input.addresses) ||
            !isValidIMessageTextMessage(input.message)
        ) {
            throw new IMessageGroupCreateInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupCreateUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "create-narrow-imessage-group",
                    data: { addresses: [...input.addresses], message: input.message }
                },
                GROUP_CREATE_TIMEOUT_MS
            );
            if (response.error !== undefined) throw refusalFor(response);
            const extra = response.extra;
            if (
                Object.keys(response).sort().join(",") !== "extra,identifier" ||
                extra === undefined ||
                Object.keys(extra).sort().join(",") !== "existing,messageGuid" ||
                restoredChatKind(response.identifier) !== "group" ||
                !isValidIMessageTextAcknowledgement(extra["messageGuid"]) ||
                typeof extra["existing"] !== "boolean"
            ) {
                throw new IMessageGroupCreateOutcomeUnknownError();
            }
            return {
                guid: response.identifier as string,
                messageGuid: extra["messageGuid"] as string,
                existing: extra["existing"] as boolean
            };
        } catch (error) {
            if (
                error instanceof IMessageGroupCreateRejectedError ||
                error instanceof IMessageGroupCreateRecipientUnavailableError ||
                error instanceof IMessageGroupCreateOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupCreateUnavailableError();
            }
            throw new IMessageGroupCreateOutcomeUnknownError();
        }
    }
}

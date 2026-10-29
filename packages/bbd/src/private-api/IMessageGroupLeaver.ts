import { isExactIMessageChat, readChatRowOrThrow } from "../data/imessage/exactIMessageChat";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";
import {
    IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE,
    isValidIMessageGroupParticipantAddress,
    isValidIMessageGroupParticipantGuid,
    type IMessageGroupParticipantTargetReader
} from "./IMessageGroupParticipantAdder";

export const IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const IMESSAGE_GROUP_LEAVE_MIN_ROSTER_SIZE = 2;
const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

function addressIdentity(address: string): string {
    return address.includes("@") ? `email:${address.toLowerCase()}` : `phone:${address}`;
}

function literalCompare(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

export class IMessageGroupLeaveInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_leave_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group leave target is invalid or unavailable");
        this.name = "IMessageGroupLeaveInvalidTargetError";
    }
}

export class IMessageGroupLeaveUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_leave_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group leave is temporarily unavailable");
        this.name = "IMessageGroupLeaveUnavailableError";
    }
}

export class IMessageGroupLeaveRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_leave_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group leave was rejected");
        this.name = "IMessageGroupLeaveRejectedError";
    }
}

export class IMessageGroupLeaveOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_leave_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group leave outcome is unknown");
        this.name = "IMessageGroupLeaveOutcomeUnknownError";
    }
}

/** Prove the complete deterministic roster for one exact existing leave-eligible group target. */
export function proveExistingIMessageGroupLeaveRoster(
    reader: IMessageGroupParticipantTargetReader,
    chatGuid: string,
    acceptAnyGroupPrefix = false
): string[] {
    if (!isValidIMessageGroupParticipantGuid(chatGuid, acceptAnyGroupPrefix))
        throw new IMessageGroupLeaveInvalidTargetError();

    const chat = readChatRowOrThrow(reader, chatGuid, () => new IMessageGroupLeaveUnavailableError());
    if (!isExactIMessageChat(chat, chatGuid, "group")) {
        throw new IMessageGroupLeaveInvalidTargetError();
    }

    const rowId = chat["ROWID"];
    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
        throw new IMessageGroupLeaveUnavailableError();
    }

    try {
        const participants = reader.getParticipants([rowId]).get(rowId);
        if (!Array.isArray(participants)) throw new IMessageGroupLeaveUnavailableError();
        if (
            participants.length < IMESSAGE_GROUP_LEAVE_MIN_ROSTER_SIZE ||
            participants.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE
        ) {
            throw new IMessageGroupLeaveInvalidTargetError();
        }

        const identities = new Set<string>();
        const roster: string[] = [];
        for (const participant of participants) {
            const address = participant?.["id"];
            if (
                participant?.["service"] !== "iMessage" ||
                !isValidIMessageGroupParticipantAddress(address) ||
                identities.has(addressIdentity(address))
            ) {
                throw new IMessageGroupLeaveUnavailableError();
            }
            identities.add(addressIdentity(address));
            roster.push(address);
        }
        return roster.sort(literalCompare);
    } catch (error) {
        if (
            error instanceof IMessageGroupLeaveInvalidTargetError ||
            error instanceof IMessageGroupLeaveUnavailableError
        ) {
            throw error;
        }
        throw new IMessageGroupLeaveUnavailableError();
    }
}

function isBoundedHelperError(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

function hasExactErrorExtra(response: TransportResponse, key: string, value: string): boolean {
    if (Object.keys(response).sort().join(",") !== "error,extra" || !isBoundedHelperError(response.error)) {
        return false;
    }
    const extra = response.extra;
    return (
        extra !== null &&
        typeof extra === "object" &&
        !Array.isArray(extra) &&
        Object.keys(extra).join(",") === key &&
        extra[key] === value
    );
}

/** Reserved exact future acknowledgement; the current reviewed helper never emits it. */
function isExactAcknowledgement(response: TransportResponse, chatGuid: string): boolean {
    const extra = response.extra;
    return (
        Object.keys(response).sort().join(",") === "extra,identifier" &&
        response.identifier === chatGuid &&
        extra !== null &&
        typeof extra === "object" &&
        !Array.isArray(extra) &&
        Object.keys(extra).join(",") === "operation" &&
        extra["operation"] === "leave"
    );
}

function isValidExpectedRoster(value: unknown): value is string[] {
    if (
        !Array.isArray(value) ||
        value.length < IMESSAGE_GROUP_LEAVE_MIN_ROSTER_SIZE ||
        value.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE
    ) {
        return false;
    }
    const identities = new Set<string>();
    let previous: string | undefined;
    for (const participant of value) {
        if (!isValidIMessageGroupParticipantAddress(participant)) return false;
        const identity = addressIdentity(participant);
        if (identities.has(identity) || (previous !== undefined && literalCompare(previous, participant) >= 0)) {
            return false;
        }
        identities.add(identity);
        previous = participant;
    }
    return true;
}

export interface IMessageGroupLeaveRequest {
    chatGuid: string;
    expectedParticipants: string[];
}

export interface IMessageGroupLeaver {
    isConnected(): boolean;
    leaveGroup(input: IMessageGroupLeaveRequest): Promise<{ guid: string }>;
}

/** Fixed exact-group adapter; it exposes no generic chat mutation selector. */
export class HelperIMessageGroupLeaver implements IMessageGroupLeaver {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;
    /** `any;+;` only while the running helper accepts it (an FP-006 build); never with the pinned 49514a1. */
    readonly #acceptsAnyGroupPrefix: () => boolean;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        enabled: boolean,
        acceptsAnyGroupPrefix: () => boolean = () => false
    ) {
        this.#transport = transport;
        this.#enabled = enabled;
        this.#acceptsAnyGroupPrefix = acceptsAnyGroupPrefix;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async leaveGroup(input: IMessageGroupLeaveRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,expectedParticipants" ||
            !isValidIMessageGroupParticipantGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidExpectedRoster(input.expectedParticipants)
        ) {
            throw new IMessageGroupLeaveInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupLeaveUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "leave-narrow-group",
                    data: {
                        chatGuid: input.chatGuid,
                        expectedParticipants: [...input.expectedParticipants]
                    }
                },
                6_000
            );
            if (
                hasExactErrorExtra(response, "errorCode", HELPER_REJECTION_CODE) ||
                hasExactErrorExtra(response, "dispatchState", "not_dispatched")
            ) {
                throw new IMessageGroupLeaveRejectedError();
            }
            if (!isExactAcknowledgement(response, input.chatGuid)) {
                throw new IMessageGroupLeaveOutcomeUnknownError();
            }
            return { guid: input.chatGuid };
        } catch (error) {
            if (
                error instanceof IMessageGroupLeaveRejectedError ||
                error instanceof IMessageGroupLeaveOutcomeUnknownError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageGroupLeaveInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupLeaveUnavailableError();
            }
            throw new IMessageGroupLeaveOutcomeUnknownError();
        }
    }
}

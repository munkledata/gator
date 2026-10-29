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

export const IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const IMESSAGE_GROUP_PARTICIPANT_REMOVE_MIN_ROSTER_SIZE = 3;

const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";
const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

function addressIdentity(address: string): string {
    return address.includes("@") ? `email:${address.toLowerCase()}` : `phone:${address}`;
}

function literalCompare(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

export class IMessageGroupParticipantRemoveInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_participant_remove_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant removal target is invalid or unavailable");
        this.name = "IMessageGroupParticipantRemoveInvalidTargetError";
    }
}

export class IMessageGroupParticipantRemoveUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_participant_remove_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group participant removal is temporarily unavailable");
        this.name = "IMessageGroupParticipantRemoveUnavailableError";
    }
}

export class IMessageGroupParticipantRemoveRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_participant_remove_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant removal was rejected");
        this.name = "IMessageGroupParticipantRemoveRejectedError";
    }
}

export class IMessageGroupParticipantRemoveOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_participant_remove_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant removal outcome is unknown");
        this.name = "IMessageGroupParticipantRemoveOutcomeUnknownError";
    }
}

/** Prove the complete deterministic pre-removal roster for one exact existing iMessage group. */
export function proveExistingIMessageGroupParticipantRemovalRoster(
    reader: IMessageGroupParticipantTargetReader,
    chatGuid: string,
    acceptAnyGroupPrefix = false
): string[] {
    if (!isValidIMessageGroupParticipantGuid(chatGuid, acceptAnyGroupPrefix)) {
        throw new IMessageGroupParticipantRemoveInvalidTargetError();
    }

    const chat = readChatRowOrThrow(reader, chatGuid, () => new IMessageGroupParticipantRemoveUnavailableError());
    if (!isExactIMessageChat(chat, chatGuid, "group")) {
        throw new IMessageGroupParticipantRemoveInvalidTargetError();
    }

    const rowId = chat["ROWID"];
    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
        throw new IMessageGroupParticipantRemoveUnavailableError();
    }

    try {
        const participants = reader.getParticipants([rowId]).get(rowId);
        if (!Array.isArray(participants)) throw new IMessageGroupParticipantRemoveUnavailableError();
        if (
            participants.length < IMESSAGE_GROUP_PARTICIPANT_REMOVE_MIN_ROSTER_SIZE ||
            participants.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE
        ) {
            throw new IMessageGroupParticipantRemoveInvalidTargetError();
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
                throw new IMessageGroupParticipantRemoveUnavailableError();
            }
            identities.add(addressIdentity(address));
            roster.push(address);
        }
        return roster.sort(literalCompare);
    } catch (error) {
        if (
            error instanceof IMessageGroupParticipantRemoveInvalidTargetError ||
            error instanceof IMessageGroupParticipantRemoveUnavailableError
        ) {
            throw error;
        }
        throw new IMessageGroupParticipantRemoveUnavailableError();
    }
}

/** Require one existing non-local participant identity while retaining the caller's exact spelling. */
export function assertIMessageGroupParticipantRemovalCandidate(
    address: string,
    expectedParticipants: readonly string[],
    vettedAliases: readonly string[]
): void {
    if (!isValidIMessageGroupParticipantAddress(address)) {
        throw new IMessageGroupParticipantRemoveInvalidTargetError();
    }
    const targetIdentity = addressIdentity(address);
    if (!expectedParticipants.some(participant => addressIdentity(participant) === targetIdentity)) {
        throw new IMessageGroupParticipantRemoveInvalidTargetError();
    }
    if (vettedAliases.length < 1 || vettedAliases.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE) {
        throw new IMessageGroupParticipantRemoveUnavailableError();
    }

    const aliasIdentities = new Set<string>();
    for (const alias of vettedAliases) {
        if (!isValidIMessageGroupParticipantAddress(alias)) {
            throw new IMessageGroupParticipantRemoveUnavailableError();
        }
        const identity = addressIdentity(alias);
        if (aliasIdentities.has(identity)) throw new IMessageGroupParticipantRemoveUnavailableError();
        aliasIdentities.add(identity);
    }
    if (aliasIdentities.has(targetIdentity)) throw new IMessageGroupParticipantRemoveInvalidTargetError();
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

function isExactAcknowledgement(response: TransportResponse, chatGuid: string, address: string): boolean {
    const extra = response.extra;
    return (
        Object.keys(response).sort().join(",") === "extra,identifier" &&
        response.identifier === chatGuid &&
        extra !== null &&
        typeof extra === "object" &&
        !Array.isArray(extra) &&
        Object.keys(extra).sort().join(",") === "address,operation" &&
        extra["operation"] === "remove" &&
        extra["address"] === address
    );
}

function isValidExpectedRoster(value: unknown, address: string): value is string[] {
    if (
        !Array.isArray(value) ||
        value.length < IMESSAGE_GROUP_PARTICIPANT_REMOVE_MIN_ROSTER_SIZE ||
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
    return identities.has(addressIdentity(address));
}

export interface IMessageGroupParticipantRemoveRequest {
    chatGuid: string;
    address: string;
    expectedParticipants: string[];
}

export interface IMessageGroupParticipantRemover {
    isConnected(): boolean;
    removeParticipant(input: IMessageGroupParticipantRemoveRequest): Promise<{ guid: string; address: string }>;
}

/** Fixed exact-group participant adapter; it exposes no generic participant mutation selector. */
export class HelperIMessageGroupParticipantRemover implements IMessageGroupParticipantRemover {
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

    async removeParticipant(input: IMessageGroupParticipantRemoveRequest): Promise<{ guid: string; address: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "address,chatGuid,expectedParticipants" ||
            !isValidIMessageGroupParticipantGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidIMessageGroupParticipantAddress(input.address) ||
            !isValidExpectedRoster(input.expectedParticipants, input.address)
        ) {
            throw new IMessageGroupParticipantRemoveInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupParticipantRemoveUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "remove-narrow-group-participant",
                    data: {
                        chatGuid: input.chatGuid,
                        address: input.address,
                        expectedParticipants: [...input.expectedParticipants]
                    }
                },
                6_000
            );
            if (
                hasExactErrorExtra(response, "errorCode", HELPER_REJECTION_CODE) ||
                hasExactErrorExtra(response, "dispatchState", "not_dispatched")
            ) {
                throw new IMessageGroupParticipantRemoveRejectedError();
            }
            if (!isExactAcknowledgement(response, input.chatGuid, input.address)) {
                throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
            }
            return { guid: input.chatGuid, address: input.address };
        } catch (error) {
            if (
                error instanceof IMessageGroupParticipantRemoveRejectedError ||
                error instanceof IMessageGroupParticipantRemoveOutcomeUnknownError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) {
                throw new IMessageGroupParticipantRemoveInvalidTargetError();
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupParticipantRemoveUnavailableError();
            }
            throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
        }
    }
}

import { z } from "zod";
import { isExactIMessageChat, readChatRowOrThrow } from "../data/imessage/exactIMessageChat";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";
import { matchesReviewedGroupGuidPrefix } from "./IMessageRestoredFeatures";

export const IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE = 64;

const E164AddressSchema = z.string().regex(/^\+[1-9][0-9]{1,14}$/);
const EmailAddressSchema = z.string().max(254).email();
export const IMessageGroupParticipantAddressSchema = z.union([E164AddressSchema, EmailAddressSchema]);
const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

export function isValidIMessageGroupParticipantGuid(value: unknown, acceptAnyGroupPrefix = false): value is string {
    return (
        typeof value === "string" &&
        matchesReviewedGroupGuidPrefix(value, acceptAnyGroupPrefix) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

export function isValidIMessageGroupParticipantAddress(value: unknown): value is string {
    return typeof value === "string" && IMessageGroupParticipantAddressSchema.safeParse(value).success;
}

function addressIdentity(address: string): string {
    return address.includes("@") ? `email:${address.toLowerCase()}` : `phone:${address}`;
}

function literalCompare(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

export interface IMessageGroupParticipantTargetReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
}

export class IMessageGroupParticipantAddInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_participant_add_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant target is invalid or unavailable");
        this.name = "IMessageGroupParticipantAddInvalidTargetError";
    }
}

export class IMessageGroupParticipantAddUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_participant_add_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group participant addition is temporarily unavailable");
        this.name = "IMessageGroupParticipantAddUnavailableError";
    }
}

export class IMessageGroupParticipantAddRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_participant_add_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant addition was rejected");
        this.name = "IMessageGroupParticipantAddRejectedError";
    }
}

export class IMessageGroupParticipantAddOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_participant_add_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group participant addition outcome is unknown");
        this.name = "IMessageGroupParticipantAddOutcomeUnknownError";
    }
}

/** Prove and return the complete deterministic roster for one exact existing iMessage group. */
export function proveExistingIMessageGroupParticipantRoster(
    reader: IMessageGroupParticipantTargetReader,
    chatGuid: string,
    acceptAnyGroupPrefix = false
): string[] {
    if (!isValidIMessageGroupParticipantGuid(chatGuid, acceptAnyGroupPrefix))
        throw new IMessageGroupParticipantAddInvalidTargetError();

    const chat = readChatRowOrThrow(reader, chatGuid, () => new IMessageGroupParticipantAddUnavailableError());
    if (!isExactIMessageChat(chat, chatGuid, "group")) {
        throw new IMessageGroupParticipantAddInvalidTargetError();
    }

    const rowId = chat["ROWID"];
    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
        throw new IMessageGroupParticipantAddUnavailableError();
    }

    try {
        const participants = reader.getParticipants([rowId]).get(rowId);
        if (
            !Array.isArray(participants) ||
            participants.length < 2 ||
            participants.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE
        ) {
            throw new IMessageGroupParticipantAddUnavailableError();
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
                throw new IMessageGroupParticipantAddUnavailableError();
            }
            identities.add(addressIdentity(address));
            roster.push(address);
        }
        return roster.sort(literalCompare);
    } catch (error) {
        if (error instanceof IMessageGroupParticipantAddUnavailableError) throw error;
        throw new IMessageGroupParticipantAddUnavailableError();
    }
}

/** Reject a target already present in the group or owned by the signed-in iMessage account. */
export function assertIMessageGroupParticipantCandidate(
    address: string,
    expectedParticipants: readonly string[],
    vettedAliases: readonly string[]
): void {
    if (!isValidIMessageGroupParticipantAddress(address)) {
        throw new IMessageGroupParticipantAddInvalidTargetError();
    }
    const targetIdentity = addressIdentity(address);
    if (expectedParticipants.some(participant => addressIdentity(participant) === targetIdentity)) {
        throw new IMessageGroupParticipantAddInvalidTargetError();
    }
    if (vettedAliases.length < 1 || vettedAliases.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE) {
        throw new IMessageGroupParticipantAddUnavailableError();
    }

    const aliasIdentities = new Set<string>();
    for (const alias of vettedAliases) {
        if (!isValidIMessageGroupParticipantAddress(alias)) {
            throw new IMessageGroupParticipantAddUnavailableError();
        }
        const identity = addressIdentity(alias);
        if (aliasIdentities.has(identity)) throw new IMessageGroupParticipantAddUnavailableError();
        aliasIdentities.add(identity);
    }
    if (aliasIdentities.has(targetIdentity)) throw new IMessageGroupParticipantAddInvalidTargetError();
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
        extra["operation"] === "add" &&
        extra["address"] === address
    );
}

function isValidExpectedRoster(value: unknown): value is string[] {
    if (!Array.isArray(value) || value.length < 2 || value.length > IMESSAGE_GROUP_PARTICIPANT_MAX_ROSTER_SIZE) {
        return false;
    }
    const identities = new Set<string>();
    let previous: string | undefined;
    for (const address of value) {
        if (!isValidIMessageGroupParticipantAddress(address)) return false;
        const identity = addressIdentity(address);
        if (identities.has(identity) || (previous !== undefined && literalCompare(previous, address) >= 0))
            return false;
        identities.add(identity);
        previous = address;
    }
    return true;
}

export interface IMessageGroupParticipantAddRequest {
    chatGuid: string;
    address: string;
    expectedParticipants: string[];
}

export interface IMessageGroupParticipantAdder {
    isConnected(): boolean;
    addParticipant(input: IMessageGroupParticipantAddRequest): Promise<{ guid: string; address: string }>;
}

/** Fixed exact-group participant adapter; it exposes no generic participant mutation selector. */
export class HelperIMessageGroupParticipantAdder implements IMessageGroupParticipantAdder {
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

    async addParticipant(input: IMessageGroupParticipantAddRequest): Promise<{ guid: string; address: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "address,chatGuid,expectedParticipants" ||
            !isValidIMessageGroupParticipantGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidIMessageGroupParticipantAddress(input.address) ||
            !isValidExpectedRoster(input.expectedParticipants) ||
            input.expectedParticipants.some(
                participant => addressIdentity(participant) === addressIdentity(input.address)
            )
        ) {
            throw new IMessageGroupParticipantAddInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupParticipantAddUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "add-narrow-group-participant",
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
                throw new IMessageGroupParticipantAddRejectedError();
            }
            if (!isExactAcknowledgement(response, input.chatGuid, input.address)) {
                throw new IMessageGroupParticipantAddOutcomeUnknownError();
            }
            return { guid: input.chatGuid, address: input.address };
        } catch (error) {
            if (
                error instanceof IMessageGroupParticipantAddRejectedError ||
                error instanceof IMessageGroupParticipantAddOutcomeUnknownError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) {
                throw new IMessageGroupParticipantAddInvalidTargetError();
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupParticipantAddUnavailableError();
            }
            throw new IMessageGroupParticipantAddOutcomeUnknownError();
        }
    }
}

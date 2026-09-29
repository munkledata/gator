import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import {
    FaceTimeCallAnswerInvalidRequestError,
    FaceTimeCallAnswerOutcomeUnknownError,
    FaceTimeCallAnswerRejectedError,
    FaceTimeCallAnswerUnavailableError,
    FaceTimeCallLeaveInvalidRequestError,
    FaceTimeCallLeaveOutcomeUnknownError,
    FaceTimeCallLeaveRejectedError,
    FaceTimeCallLeaveUnavailableError,
    isCanonicalFaceTimeCallUuid,
    type FaceTimeCallAnswerer,
    type FaceTimeCallLeaver
} from "../../private-api/FaceTimeCallController";
import {
    FACETIME_CALL_START_REPLAY_TTL_MS,
    FACETIME_CALL_START_SUCCESS_MARKER,
    FaceTimeCallStartInvalidRequestError,
    FaceTimeCallStartOutcomeUnknownError,
    FaceTimeCallStartRejectedError,
    FaceTimeCallStartUnavailableError,
    isCanonicalFaceTimeCallAddress,
    isFaceTimeCallStartSuccessMarker,
    type FaceTimeCallStarter
} from "../../private-api/FaceTimeCallStarter";
import {
    FACETIME_LINK_MAX_UTF8_BYTES,
    FACETIME_LINK_REPLAY_TTL_MS,
    FACETIME_LINK_SUCCESS_MARKER,
    FaceTimeLinkInvalidRequestError,
    FaceTimeLinkOutcomeUnknownError,
    FaceTimeLinkRejectedError,
    FaceTimeLinkUnavailableError,
    isFaceTimeJoinUrl,
    isFaceTimeLinkSuccessMarker,
    type FaceTimeLinkCreator
} from "../../private-api/FaceTimeLinkCreator";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache
} from "../../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../../messaging/idempotencyFingerprint";
import { RCS_TEMP_GUID_MAX_BYTES } from "../../rcs/rcsAttemptCorrelation";

const AnswerResultSchema = z.object({ answered: z.literal(true) }).strict();
const LeaveResultSchema = z.object({ left: z.literal(true) }).strict();
const LinkResultSchema = z
    .object({
        link: z.string().refine(isFaceTimeJoinUrl, {
            message: `link must be a canonical Apple FaceTime join URL up to ${FACETIME_LINK_MAX_UTF8_BYTES} bytes`
        })
    })
    .strict();
const StartCallResultSchema = z.object({ started: z.literal(true) }).strict();

const FACETIME_LINK_ERRORS = [
    {
        status: 400,
        type: "facetime_link_invalid",
        retryable: false,
        description: "The request does not contain one bounded, well-formed durable idempotency key.",
        fallbackMessage: "The FaceTime link request is invalid"
    },
    {
        status: 503,
        type: "facetime_link_unavailable",
        retryable: true,
        description:
            "No request was dispatched because the dedicated FaceTime link helper is disabled or disconnected.",
        fallbackMessage: "FaceTime link creation is temporarily unavailable"
    },
    {
        status: 409,
        type: "facetime_link_rejected",
        retryable: false,
        description: "The helper explicitly rejected the fixed plain-link command.",
        fallbackMessage: "The FaceTime link request was rejected"
    },
    {
        status: 409,
        type: "facetime_link_outcome_unknown",
        retryable: false,
        description: "A link may have been created, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The FaceTime link creation outcome is unknown"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded durable idempotency ledger has no capacity for another request.",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const FACETIME_CALL_START_ERRORS = [
    {
        status: 400,
        type: "facetime_call_start_invalid",
        retryable: false,
        description: "The request does not contain one canonical FaceTime address and bounded idempotency key.",
        fallbackMessage: "The FaceTime call request is invalid"
    },
    {
        status: 503,
        type: "facetime_call_start_unavailable",
        retryable: true,
        description: "No call was dispatched because the dedicated FaceTime helper is disabled or disconnected.",
        fallbackMessage: "FaceTime call start is temporarily unavailable"
    },
    {
        status: 409,
        type: "facetime_call_start_rejected",
        retryable: false,
        description: "The helper explicitly rejected the fixed call-start command before dispatch.",
        fallbackMessage: "The FaceTime call request was rejected"
    },
    {
        status: 409,
        type: "facetime_call_start_outcome_unknown",
        retryable: false,
        description: "The call may have started, so this idempotency key can never dispatch again.",
        fallbackMessage: "The FaceTime call start outcome is unknown"
    },
    {
        status: 400,
        type: "idempotency_key_invalid",
        retryable: false,
        description: "The idempotency key is empty, oversized, or malformed.",
        fallbackMessage: "the idempotency key is invalid"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded durable idempotency ledger has no capacity for another request.",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const FACETIME_CALL_ANSWER_ERRORS = [
    {
        status: 400,
        type: "facetime_call_answer_invalid",
        retryable: false,
        description: "The request does not contain one canonical lowercase call UUID and bounded idempotency key.",
        fallbackMessage: "The FaceTime call answer request is invalid"
    },
    {
        status: 503,
        type: "facetime_call_answer_unavailable",
        retryable: true,
        description: "No answer command was dispatched because the dedicated FaceTime helper is unavailable.",
        fallbackMessage: "FaceTime call answer is temporarily unavailable"
    },
    {
        status: 409,
        type: "facetime_call_answer_rejected",
        retryable: false,
        description: "The helper rejected the exact call target before dispatch.",
        fallbackMessage: "The FaceTime call answer request was rejected"
    },
    {
        status: 409,
        type: "facetime_call_answer_outcome_unknown",
        retryable: false,
        description: "The call may have been answered, so this idempotency key can never dispatch again.",
        fallbackMessage: "The FaceTime call answer outcome is unknown"
    },
    {
        status: 400,
        type: "idempotency_key_invalid",
        retryable: false,
        description: "The idempotency key is empty, oversized, or malformed.",
        fallbackMessage: "the idempotency key is invalid"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded durable idempotency ledger has no capacity for another request.",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const FACETIME_CALL_LEAVE_ERRORS = [
    {
        status: 400,
        type: "facetime_call_leave_invalid",
        retryable: false,
        description: "The request does not contain one canonical lowercase call UUID and bounded idempotency key.",
        fallbackMessage: "The FaceTime call leave request is invalid"
    },
    {
        status: 503,
        type: "facetime_call_leave_unavailable",
        retryable: true,
        description: "No leave command was dispatched because the dedicated FaceTime helper is unavailable.",
        fallbackMessage: "FaceTime call leave is temporarily unavailable"
    },
    {
        status: 409,
        type: "facetime_call_leave_rejected",
        retryable: false,
        description: "The helper rejected the exact call target before dispatch.",
        fallbackMessage: "The FaceTime call leave request was rejected"
    },
    {
        status: 409,
        type: "facetime_call_leave_outcome_unknown",
        retryable: false,
        description: "The call may have been left, so this idempotency key can never dispatch again.",
        fallbackMessage: "The FaceTime call leave outcome is unknown"
    },
    {
        status: 400,
        type: "idempotency_key_invalid",
        retryable: false,
        description: "The idempotency key is empty, oversized, or malformed.",
        fallbackMessage: "the idempotency key is invalid"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded durable idempotency ledger has no capacity for another request.",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

function isBoundedTempGuid(value: string): boolean {
    return (
        value.length > 0 &&
        Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
        Buffer.from(value, "utf8").toString("utf8") === value
    );
}

function isFaceTimeLinkResult(value: unknown): value is { link: string } {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    try {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return false;
        const record = value as Record<string, unknown>;
        const keys = Reflect.ownKeys(record);
        return keys.length === 1 && keys[0] === "link" && isFaceTimeJoinUrl(record["link"]);
    } catch {
        return false;
    }
}

export interface FaceTimeOperationDeps {
    /** Independently gated fixed answer command; absent compositions fail closed. */
    callAnswerer?: FaceTimeCallAnswerer;
    /** Independently gated fixed leave command; absent compositions fail closed. */
    callLeaver?: FaceTimeCallLeaver;
    /** Independently gated fixed plain-link command; absent compositions fail closed. */
    linkCreator?: FaceTimeLinkCreator;
    /** Independently gated fixed call-start command; absent compositions fail closed. */
    callStarter?: FaceTimeCallStarter;
    /** Shared durable mutation ledger. FaceTime mutations are never dispatched without it. */
    idempotency?: IdempotencyCache<unknown>;
}

export function buildFaceTimeOperations(deps: FaceTimeOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "answer-facetime-call",
            method: "POST",
            path: "/api/v1/facetime/call/answer",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z.object({ callUuid: z.string(), tempGuid: z.string() }).strict(),
            outputSchema: AnswerResultSchema,
            errors: FACETIME_CALL_ANSWER_ERRORS,
            summary: "Answer one exact FaceTime call through the dedicated default-off helper command",
            handler: async (_ctx, input) => {
                if (!isCanonicalFaceTimeCallUuid(input.callUuid) || !isBoundedTempGuid(input.tempGuid)) {
                    throw new FaceTimeCallAnswerInvalidRequestError();
                }
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable FaceTime call-answer retry protection is unavailable"
                    );
                }

                try {
                    await deps.idempotency.run(
                        input.tempGuid,
                        idempotencyFingerprint("answer-facetime-call", { callUuid: input.callUuid }),
                        async lease => {
                            const answerer = deps.callAnswerer;
                            if (!answerer?.isConnected()) throw new FaceTimeCallAnswerUnavailableError();
                            try {
                                await answerer.answerCall({ callUuid: input.callUuid });
                                // Lineage 693647 cannot prove success. A future-looking adapter result
                                // still means the mutation crossed the boundary without a trusted receipt.
                                throw new FaceTimeCallAnswerOutcomeUnknownError();
                            } catch (error) {
                                if (
                                    error instanceof FaceTimeCallAnswerInvalidRequestError ||
                                    error instanceof FaceTimeCallAnswerUnavailableError ||
                                    error instanceof FaceTimeCallAnswerRejectedError
                                ) {
                                    throw error;
                                }
                                lease.retainRejection();
                                throw error instanceof FaceTimeCallAnswerOutcomeUnknownError
                                    ? error
                                    : new FaceTimeCallAnswerOutcomeUnknownError();
                            }
                        }
                    );
                    throw new FaceTimeCallAnswerOutcomeUnknownError();
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new FaceTimeCallAnswerOutcomeUnknownError();
                    }
                    throw error;
                }
            }
        }),
        defineContractOperation({
            name: "leave-facetime-call",
            method: "POST",
            path: "/api/v1/facetime/call/leave",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z.object({ callUuid: z.string(), tempGuid: z.string() }).strict(),
            outputSchema: LeaveResultSchema,
            errors: FACETIME_CALL_LEAVE_ERRORS,
            summary: "Leave one exact FaceTime call through the dedicated default-off helper command",
            handler: async (_ctx, input) => {
                if (!isCanonicalFaceTimeCallUuid(input.callUuid) || !isBoundedTempGuid(input.tempGuid)) {
                    throw new FaceTimeCallLeaveInvalidRequestError();
                }
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable FaceTime call-leave retry protection is unavailable"
                    );
                }

                try {
                    await deps.idempotency.run(
                        input.tempGuid,
                        idempotencyFingerprint("leave-facetime-call", { callUuid: input.callUuid }),
                        async lease => {
                            const leaver = deps.callLeaver;
                            if (!leaver?.isConnected()) throw new FaceTimeCallLeaveUnavailableError();
                            try {
                                await leaver.leaveCall({ callUuid: input.callUuid });
                                throw new FaceTimeCallLeaveOutcomeUnknownError();
                            } catch (error) {
                                if (
                                    error instanceof FaceTimeCallLeaveInvalidRequestError ||
                                    error instanceof FaceTimeCallLeaveUnavailableError ||
                                    error instanceof FaceTimeCallLeaveRejectedError
                                ) {
                                    throw error;
                                }
                                lease.retainRejection();
                                throw error instanceof FaceTimeCallLeaveOutcomeUnknownError
                                    ? error
                                    : new FaceTimeCallLeaveOutcomeUnknownError();
                            }
                        }
                    );
                    throw new FaceTimeCallLeaveOutcomeUnknownError();
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new FaceTimeCallLeaveOutcomeUnknownError();
                    }
                    throw error;
                }
            }
        }),
        defineContractOperation({
            name: "create-facetime-link",
            method: "POST",
            path: "/api/v1/facetime/link",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z.object({ tempGuid: z.string() }).strict(),
            outputSchema: LinkResultSchema,
            errors: FACETIME_LINK_ERRORS,
            summary: "Create one plain Apple FaceTime link through the dedicated default-off helper command",
            handler: async (_ctx, input) => {
                if (!isBoundedTempGuid(input.tempGuid)) throw new FaceTimeLinkInvalidRequestError();
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable FaceTime link retry protection is unavailable"
                    );
                }

                let createdLink: string | undefined;
                try {
                    const result = await deps.idempotency.run(
                        input.tempGuid,
                        idempotencyFingerprint("create-facetime-link", {}),
                        async lease => {
                            const creator = deps.linkCreator;
                            if (!creator?.isConnected()) throw new FaceTimeLinkUnavailableError();
                            lease.retainSuccessFor(FACETIME_LINK_REPLAY_TTL_MS);
                            try {
                                const created = await creator.createLink({});
                                if (!isFaceTimeLinkResult(created)) throw new FaceTimeLinkOutcomeUnknownError();
                                createdLink = created.link;
                                return FACETIME_LINK_SUCCESS_MARKER;
                            } catch (error) {
                                if (
                                    error instanceof FaceTimeLinkInvalidRequestError ||
                                    error instanceof FaceTimeLinkUnavailableError ||
                                    error instanceof FaceTimeLinkRejectedError
                                ) {
                                    throw error;
                                }
                                lease.retainRejection();
                                throw error instanceof FaceTimeLinkOutcomeUnknownError
                                    ? error
                                    : new FaceTimeLinkOutcomeUnknownError();
                            }
                        }
                    );
                    if (!isFaceTimeLinkSuccessMarker(result) || createdLink === undefined) {
                        throw new FaceTimeLinkOutcomeUnknownError();
                    }
                    return { link: createdLink };
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new FaceTimeLinkOutcomeUnknownError();
                    }
                    throw error;
                }
            }
        }),
        defineContractOperation({
            name: "start-facetime-call",
            method: "POST",
            path: "/api/v1/facetime/call",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    address: z.string(),
                    video: z.boolean(),
                    tempGuid: z.string()
                })
                .strict(),
            outputSchema: StartCallResultSchema,
            errors: FACETIME_CALL_START_ERRORS,
            summary: "Start one FaceTime call through the dedicated default-off helper command",
            handler: async (_ctx, input) => {
                if (!isCanonicalFaceTimeCallAddress(input.address) || !isBoundedTempGuid(input.tempGuid)) {
                    throw new FaceTimeCallStartInvalidRequestError();
                }
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable FaceTime call retry protection is unavailable"
                    );
                }

                try {
                    const result = await deps.idempotency.run(
                        input.tempGuid,
                        idempotencyFingerprint("start-facetime-call", {
                            address: input.address,
                            video: input.video
                        }),
                        async lease => {
                            const starter = deps.callStarter;
                            if (!starter?.isConnected()) throw new FaceTimeCallStartUnavailableError();
                            lease.retainSuccessFor(FACETIME_CALL_START_REPLAY_TTL_MS);
                            try {
                                const started = await starter.startCall({
                                    address: input.address,
                                    video: input.video
                                });
                                if (
                                    started === null ||
                                    typeof started !== "object" ||
                                    Array.isArray(started) ||
                                    Reflect.ownKeys(started).length !== 1 ||
                                    started.started !== true
                                ) {
                                    throw new FaceTimeCallStartOutcomeUnknownError();
                                }
                                return FACETIME_CALL_START_SUCCESS_MARKER;
                            } catch (error) {
                                if (
                                    error instanceof FaceTimeCallStartInvalidRequestError ||
                                    error instanceof FaceTimeCallStartUnavailableError ||
                                    error instanceof FaceTimeCallStartRejectedError
                                ) {
                                    throw error;
                                }
                                lease.retainRejection();
                                throw error instanceof FaceTimeCallStartOutcomeUnknownError
                                    ? error
                                    : new FaceTimeCallStartOutcomeUnknownError();
                            }
                        }
                    );
                    if (!isFaceTimeCallStartSuccessMarker(result)) {
                        throw new FaceTimeCallStartOutcomeUnknownError();
                    }
                    return { started: true as const };
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new FaceTimeCallStartOutcomeUnknownError();
                    }
                    throw error;
                }
            }
        })
    ];
}

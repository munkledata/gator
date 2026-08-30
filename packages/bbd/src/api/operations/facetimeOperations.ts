import { z } from "zod";
import { defineContractOperation, type Operation } from "../Operation";
import type { FaceTimeService } from "../../facetime/FaceTimeService";

const AnswerResultSchema = z.object({ answered: z.boolean() }).strict();
const LeaveResultSchema = z.object({ left: z.boolean() }).strict();
const LinkResultSchema = z.object({ link: z.string().nullable() }).strict();
const StartCallResultSchema = z.object({
    call_uuid: z.string().nullable(),
    link: z.string().nullable()
}).strict();

export interface FaceTimeOperationDeps {
    facetime: FaceTimeService;
}

export function buildFaceTimeOperations(deps: FaceTimeOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "answer-facetime",
            method: "POST",
            path: "/api/v1/facetime/:uuid/answer",
            auth: true,
            input: z.object({ uuid: z.string().min(1) }),
            outputSchema: AnswerResultSchema,
            summary: "Retired/unavailable: answering a FaceTime call requires the Private API helper",
            handler: async (_ctx, input) => {
                await deps.facetime.answer(input.uuid);
                return { answered: true };
            }
        }),
        defineContractOperation({
            name: "leave-facetime",
            method: "POST",
            path: "/api/v1/facetime/:uuid/leave",
            auth: true,
            input: z.object({ uuid: z.string().min(1) }),
            outputSchema: LeaveResultSchema,
            summary: "Retired/unavailable: leaving a FaceTime call requires the Private API helper",
            handler: async (_ctx, input) => {
                await deps.facetime.leave(input.uuid);
                return { left: true };
            }
        }),
        defineContractOperation({
            name: "create-facetime-link",
            method: "POST",
            path: "/api/v1/facetime/link",
            auth: true,
            input: z.object({ addresses: z.array(z.string().min(1)).optional() }).passthrough(),
            outputSchema: LinkResultSchema,
            summary: "Retired/unavailable: creating a FaceTime link requires the Private API helper",
            handler: (_ctx, input) => deps.facetime.createLink(input.addresses)
        }),
        defineContractOperation({
            name: "start-facetime",
            method: "POST",
            path: "/api/v1/facetime/call",
            auth: true,
            input: z.object({
                addresses: z.array(z.string().min(1)).min(1),
                video: z.boolean(),
                from: z.string().min(1).optional()
            }),
            outputSchema: StartCallResultSchema,
            summary: "Retired/unavailable: placing a FaceTime call requires the Private API helper",
            handler: async (_ctx, input) => {
                const { callUuid, link } = await deps.facetime.startCall(
                    input.addresses,
                    input.video,
                    input.from
                );
                // snake_case on the wire to match the existing FaceTime client contract.
                return { call_uuid: callUuid, link };
            }
        })
    ];
}

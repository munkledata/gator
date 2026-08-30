import { z } from "zod";
import { defineContractOperation, type Operation } from "../Operation";
import {
    DOWNLOAD_GRANT_MINT_PATH,
    type DownloadGrantService,
    isValidDownloadGrantResourceId
} from "../downloadGrant";

const DownloadGrantTargetSchema = z.enum([
    "attachment-download",
    "attachment-metadata",
    "rcs-attachment-download",
    "contact-avatar",
    "chat-background"
]);

const CreateDownloadGrantInputSchema = z
    .object({
        target: DownloadGrantTargetSchema,
        resourceId: z
            .string()
            .refine(isValidDownloadGrantResourceId, { message: "resourceId is not a valid route identifier" })
    })
    .strict();

const CreateDownloadGrantResultSchema = z
    .object({
        url: z.string().startsWith("/").max(8_192),
        expiresAt: z.number().int().positive()
    })
    .strict();

export function buildDownloadGrantOperations(grants: DownloadGrantService): Operation[] {
    return [
        defineContractOperation({
            name: "create-download-grant",
            method: "POST",
            path: DOWNLOAD_GRANT_MINT_PATH,
            auth: true,
            input: CreateDownloadGrantInputSchema,
            outputSchema: CreateDownloadGrantResultSchema,
            examples: [
                {
                    name: "attachment-stream",
                    input: { target: "attachment-download", resourceId: "at_0_example" },
                    output: {
                        url: "/api/v1/attachment/at_0_example/download?downloadGrant=1.1800000120.example-signature",
                        expiresAt: 1_800_000_120_000
                    }
                }
            ],
            summary: "Create a short-lived, resource-scoped read URL",
            handler: (_context, input) => grants.issue(input.target, input.resourceId)
        })
    ];
}

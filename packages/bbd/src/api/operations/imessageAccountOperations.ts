import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { IMessageAccountStatusReader } from "../../private-api/IMessageAccountStatusReader";

export interface IMessageAccountOperationDeps {
    accountStatus: IMessageAccountStatusReader;
}

const NullableIdentityString = z.string().max(256).nullable();
const NullableAliasString = z.string().max(254).nullable();
const NullableStatusString = z.string().max(512).nullable();
const AccountStatusResultSchema = z.object({
    appleId: NullableIdentityString,
    displayName: NullableIdentityString,
    activeAlias: NullableAliasString,
    aliases: z.array(z.string().min(1).max(254)).max(32),
    vettedAliases: z.array(z.string().min(1).max(254)).max(32),
    loginStatusMessage: NullableStatusString
}).strict();

const ACCOUNT_STATUS_UNAVAILABLE_ERROR = {
    status: 503,
    type: "imessage_account_status_unavailable",
    retryable: true,
    description: "The reviewed Messages helper is absent, starting, disconnected, or unable to answer.",
    exampleMessage: "iMessage account status is temporarily unavailable",
    fallbackMessage: "iMessage account status is temporarily unavailable"
} as const satisfies OperationErrorContract;

/** Read-only account status, deliberately separate from the retired iCloud alias-mutation family. */
export function buildIMessageAccountOperations(deps: IMessageAccountOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "imessage-account-status",
            method: "GET",
            path: "/api/v1/imessage/account/status",
            auth: true,
            rejectHttpQuery: true,
            deviceScopes: ["personal-data:read"],
            input: z.object({}).strict(),
            outputSchema: AccountStatusResultSchema,
            errors: [ACCOUNT_STATUS_UNAVAILABLE_ERROR],
            summary: "Read bounded iMessage account and alias status from the authenticated Messages helper",
            handler: async () => deps.accountStatus.read()
        })
    ];
}

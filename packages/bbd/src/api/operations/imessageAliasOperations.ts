import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { isValidIMessageAlias, type IMessageAliasChanger } from "../../private-api/IMessageAliasChanger";

export interface IMessageAliasOperationDeps {
    aliasChanger: IMessageAliasChanger;
}

const AliasInputSchema = z.object({
    alias: z.string().min(1).max(254).refine(isValidIMessageAlias)
}).strict();
const AliasResultSchema = z.object({ activeAlias: z.string().min(1).max(254) }).strict();

const ALIAS_ERRORS = [
    {
        status: 400,
        type: "validation",
        retryable: false,
        description: "The requested alias is missing, malformed, or too large.",
        fallbackMessage: "The selected iMessage alias is invalid."
    },
    {
        status: 400,
        type: "imessage_alias_invalid",
        retryable: false,
        description: "A direct caller supplied an invalid alias to the narrow adapter.",
        fallbackMessage: "The selected iMessage alias is invalid."
    },
    {
        status: 400,
        type: "imessage_alias_not_vetted",
        retryable: false,
        description: "The selected alias is not in the active account's vetted alias list.",
        fallbackMessage: "The selected alias is not enabled for this iMessage account."
    },
    {
        status: 503,
        type: "imessage_alias_change_unavailable",
        retryable: true,
        description: "No mutation was dispatched because the gated helper or its preflight account read is unavailable.",
        fallbackMessage: "iMessage alias change is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_alias_outcome_unknown",
        retryable: false,
        description: "The command may have run, but its acknowledgement or account readback did not prove the final alias.",
        fallbackMessage: "iMessage alias change outcome is unknown; check the current alias before trying again"
    }
] as const satisfies readonly OperationErrorContract[];

/** A separately gated send-from change; the retired iCloud sender and generic transport stay closed. */
export function buildIMessageAliasOperations(deps: IMessageAliasOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "imessage-alias-change",
            method: "POST",
            path: "/api/v1/imessage/account/alias",
            auth: true,
            rejectHttpQuery: true,
            deviceScopes: ["messages:write"],
            input: AliasInputSchema,
            outputSchema: AliasResultSchema,
            errors: ALIAS_ERRORS,
            summary: "Set one currently vetted iMessage send-from alias through the narrow Messages helper",
            handler: async (_ctx, input) => deps.aliasChanger.changeAlias(input.alias)
        })
    ];
}

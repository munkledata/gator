import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { MessageSender } from "../../messaging/MessageSender";

export interface IcloudOperationDeps {
    sender: MessageSender;
}

const AccountInfoResultSchema = z.object({
    appleId: z.string().nullable(),
    displayName: z.string().nullable(),
    activeAlias: z.string().nullable(),
    aliases: z.array(z.string()),
    vettedAliases: z.array(z.string()),
    loginStatusMessage: z.string().nullable()
}).strict();
/** The app's camelCase account shape (mirrors the RN client's `AccountInfo`). */
type AccountInfoV1 = z.infer<typeof AccountInfoResultSchema>;

const SetAliasResultSchema = z.object({ activeAlias: z.string().min(1) }).strict();

const ICLOUD_ALIAS_NOT_VETTED_MESSAGE = "The selected alias is not enabled for this iCloud account.";
const ICLOUD_ALIAS_NOT_VETTED_ERROR = {
    status: 400,
    description: "The selected send-from alias is not present in the account's vetted alias list.",
    type: "icloud_alias_not_vetted",
    retryable: false,
    exampleMessage: ICLOUD_ALIAS_NOT_VETTED_MESSAGE,
    fallbackMessage: ICLOUD_ALIAS_NOT_VETTED_MESSAGE
} as const satisfies OperationErrorContract;

class IcloudAliasNotVettedError extends Error {
    readonly status = ICLOUD_ALIAS_NOT_VETTED_ERROR.status;
    readonly type = ICLOUD_ALIAS_NOT_VETTED_ERROR.type;
    readonly retryable = ICLOUD_ALIAS_NOT_VETTED_ERROR.retryable;

    constructor() {
        super(ICLOUD_ALIAS_NOT_VETTED_MESSAGE);
        this.name = "IcloudAliasNotVettedError";
    }
}

const asString = (v: unknown): string | null =>
    typeof v === "string" && v.length > 0 ? v : null;

const asStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(asString).filter((s): s is string => s !== null) : [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Map the retained helper-compatibility snake_case account dict to the app's camelCase
 * `AccountInfo`. The RN client's schema is loose + all-nullish, so a raw snake_case passthrough
 * would parse as 200-but-every-field-null ("No aliases found"). The historical helper keys are
 * apple_id/account_name/active_alias/aliases/vetted_aliases/login_status_message, where
 * `vetted_aliases` is an array of `{ Alias }` objects (capital A) — flattened to a
 * string[]. Tolerant of missing keys and of aliases given as either objects or strings.
 */
function normalizeAccount(raw: Record<string, unknown>): AccountInfoV1 {
    const rawVetted = raw["vetted_aliases"];
    const vettedAliases = Array.isArray(rawVetted)
        ? rawVetted
              .map((e) => {
                  if (typeof e === "string") return e;
                  if (isRecord(e)) return asString(e["Alias"]);
                  return null;
              })
              .filter((s): s is string => s !== null)
        : [];
    return {
        appleId: asString(raw["apple_id"]),
        displayName: asString(raw["account_name"]),
        activeAlias: asString(raw["active_alias"]),
        aliases: asStringArray(raw["aliases"]),
        vettedAliases,
        loginStatusMessage: asString(raw["login_status_message"])
    };
}

/**
 * Retained iCloud/iMessage account compatibility operations. Both depend on broad helper authority
 * that remains disconnected; the separate availability reader cannot be borrowed here:
 *  - GET  /api/v1/icloud/account         → the signed-in account + its aliases
 *  - POST /api/v1/icloud/account/alias   → set which vetted alias new chats send FROM
 * Both require auth, but their sender always receives the disabled mutation transport, so neither
 * route can succeed. The normalization and validation remain only to preserve the older wire boundary.
 */
export function buildIcloudOperations(deps: IcloudOperationDeps): Operation[] {
    return [
        defineContractOperation({
            name: "icloud-account-info",
            method: "GET",
            path: "/api/v1/icloud/account",
            auth: true,
            input: z.object({}).passthrough(),
            outputSchema: AccountInfoResultSchema,
            summary: "Retired/unavailable: iMessage/iCloud account lookup requires the Private API helper",
            handler: async () => normalizeAccount(await deps.sender.getAccountInfo())
        }),
        defineContractOperation({
            name: "icloud-set-alias",
            method: "POST",
            path: "/api/v1/icloud/account/alias",
            auth: true,
            input: z.object({ alias: z.string().min(1) }),
            outputSchema: SetAliasResultSchema,
            errors: [ICLOUD_ALIAS_NOT_VETTED_ERROR],
            summary: "Retired/unavailable: changing the send-from alias requires the Private API helper",
            handler: async (_ctx, input) => {
                const account = normalizeAccount(await deps.sender.getAccountInfo());
                if (!account.vettedAliases.includes(input.alias)) {
                    throw new IcloudAliasNotVettedError();
                }
                await deps.sender.setActiveAlias(input.alias);
                return { activeAlias: input.alias };
            }
        })
    ];
}

import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { MessageSender } from "../../messaging/MessageSender";

export interface IcloudOperationDeps {
    sender: MessageSender;
}

/** The app's camelCase account shape (mirrors the RN client's `AccountInfo`). */
interface AccountInfoV1 {
    appleId: string | null;
    displayName: string | null;
    activeAlias: string | null;
    aliases: string[];
    vettedAliases: string[];
    loginStatusMessage: string | null;
}

const asString = (v: unknown): string | null =>
    typeof v === "string" && v.length > 0 ? v : null;

const asStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(asString).filter((s): s is string => s !== null) : [];

/**
 * Map the helper's snake_case account dict to the app's camelCase `AccountInfo`. The RN
 * client's schema is loose + all-nullish, so a raw snake_case passthrough would parse as
 * 200-but-every-field-null ("No aliases found") — normalizing HERE is what makes the
 * screen work (do NOT rely on the app parser). The helper keys are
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
                  if (e && typeof e === "object") return asString((e as Record<string, unknown>)["Alias"]);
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
 * iCloud/iMessage account operations, backed by the injected Private-API helper (the same
 * transport `handleOperations` uses). Mirrors the app's `account.tsx` screen:
 *  - GET  /api/v1/icloud/account         → the signed-in account + its aliases
 *  - POST /api/v1/icloud/account/alias   → set which vetted alias new chats send FROM
 * Both require auth. The GET normalizes snake→camel so the RN client's camelCase
 * `AccountInfo` parses with populated values; the POST validates the alias is Apple-vetted
 * before switching (upstream parity — a clearer error than the helper's own rejection).
 */
export function buildIcloudOperations(deps: IcloudOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "icloud-account-info",
            method: "GET",
            path: "/api/v1/icloud/account",
            auth: true,
            input: z.object({}).passthrough(),
            summary: "Signed-in iMessage/iCloud account + aliases (Private API)",
            handler: async () => normalizeAccount(await deps.sender.getAccountInfo())
        }),
        defineOperation({
            name: "icloud-set-alias",
            method: "POST",
            path: "/api/v1/icloud/account/alias",
            auth: true,
            input: z.object({ alias: z.string().min(1) }),
            summary: "Set the active send-from alias (must be Apple-vetted)",
            handler: async (_ctx, input) => {
                const account = normalizeAccount(await deps.sender.getAccountInfo());
                if (!account.vettedAliases.includes(input.alias)) {
                    throw new Error(`Alias "${input.alias}" is not enabled for this iCloud account`);
                }
                await deps.sender.setActiveAlias(input.alias);
                return { activeAlias: input.alias };
            }
        })
    ];
}

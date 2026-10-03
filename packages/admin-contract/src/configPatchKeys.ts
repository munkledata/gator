import { CONFIG_READ_FIELDS, CONFIG_SECRET_KEY_MAP, type CanonicalConfigField } from "./configFields";

/** Config status is read-only. All other names come from the explicit field inventory;
 * enableZrok is a write-only compatibility command, never a readable dashboard setting. */
type WritableConfigField = {
    [K in CanonicalConfigField]: (typeof CONFIG_READ_FIELDS)[K]["writable"] extends true ? K : never;
}[CanonicalConfigField];
const readableFamilies = (Object.keys(CONFIG_READ_FIELDS) as CanonicalConfigField[])
    .filter(
        (key): key is Exclude<WritableConfigField, "notifications"> =>
            CONFIG_READ_FIELDS[key].writable && key !== "notifications"
    )
    .map(canonical => ({ canonical, alias: CONFIG_READ_FIELDS[canonical].alias }));
export const CONFIG_PATCH_KEY_FAMILIES = [
    ...readableFamilies,
    { canonical: "cloudflareDdnsApiToken", alias: CONFIG_SECRET_KEY_MAP.cloudflareDdnsApiToken },
    { canonical: "messageBackupSmbPassword", alias: CONFIG_SECRET_KEY_MAP.messageBackupSmbPassword },
    { canonical: "enableZrok", alias: "enable_zrok" },
    { canonical: "notifications", alias: null },
    { canonical: "password", alias: null }
] as const;
export type AcceptedConfigPatchKey = Exclude<(typeof CONFIG_PATCH_KEY_FAMILIES)[number]["canonical" | "alias"], null>;
export const ACCEPTED_CONFIG_PATCH_KEYS: readonly AcceptedConfigPatchKey[] = CONFIG_PATCH_KEY_FAMILIES.flatMap(
    ({ canonical, alias }) => (alias === null ? [canonical] : [canonical, alias])
);

const ACCEPTED_CONFIG_PATCH_KEY_SET: ReadonlySet<string> = new Set(ACCEPTED_CONFIG_PATCH_KEYS);

export function isAcceptedConfigPatchKey(key: PropertyKey): key is AcceptedConfigPatchKey {
    return typeof key === "string" && ACCEPTED_CONFIG_PATCH_KEY_SET.has(key);
}

/** Reject every unknown own key, including symbols, non-enumerable leaves, and `undefined` values. */
export function hasOnlyAcceptedConfigPatchKeys(
    value: unknown
): value is Partial<Record<AcceptedConfigPatchKey, unknown>> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    try {
        return Reflect.ownKeys(value).every(isAcceptedConfigPatchKey);
    } catch {
        return false;
    }
}

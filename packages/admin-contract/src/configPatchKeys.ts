import { CONFIG_READ_FIELDS, type CONFIG_SECRET_KEYS, type CanonicalConfigField } from "./configFields";

/** Config status is read-only. All other names come from the explicit field inventory;
 * enableZrok is a write-only compatibility command, never a readable dashboard setting. */
type WritableConfigField = {
    [K in CanonicalConfigField]: (typeof CONFIG_READ_FIELDS)[K]["writable"] extends true ? K : never;
}[CanonicalConfigField];
export type AcceptedConfigPatchKey = WritableConfigField | (typeof CONFIG_SECRET_KEYS)[number] | "enableZrok";
const writableReadFields = (Object.keys(CONFIG_READ_FIELDS) as CanonicalConfigField[]).filter(
    (key): key is Exclude<WritableConfigField, "notifications"> =>
        CONFIG_READ_FIELDS[key].writable && key !== "notifications"
);
/** Every top-level key a config write may name: one camelCase name for each setting. */
export const ACCEPTED_CONFIG_PATCH_KEYS: readonly AcceptedConfigPatchKey[] = [
    ...writableReadFields,
    "cloudflareDdnsApiToken",
    "messageBackupSmbPassword",
    "enableZrok",
    "notifications",
    "password"
];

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

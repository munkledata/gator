import fs from "node:fs";
import { types as utilTypes } from "node:util";
import { decryptCacheBuffer } from "./cache";
import { FMF_FRIEND_CACHE_PATH } from "../paths";

function emptyNames(): Record<string, string> {
    return Object.create(null) as Record<string, string>;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
    if (
        value === null ||
        typeof value !== "object" ||
        utilTypes.isProxy(value) ||
        Array.isArray(value)
    ) return false;
    try {
        const prototype = Object.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
    } catch {
        return false;
    }
}

type OwnDataValue = { ok: true; value: unknown } | { ok: false };

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        return descriptor && Object.hasOwn(descriptor, "value")
            ? { ok: true, value: descriptor.value }
            : { ok: false };
    } catch {
        return { ok: false };
    }
}

/**
 * Reads friend display names from the encrypted FMF cache (`FriendCacheData.data`). Ported from
 * upstream PR #810. The decrypted plaintext is a binary plist dict whose `contacts` map is keyed by
 * findMyId and holds `{ displayName, ... }` per friend.
 *
 * @returns A map of findMyId (trailing `~` stripped) -> displayName.
 */
export const readFmfContacts = async (fmfKey: Buffer): Promise<Record<string, string>> => {
    const names = emptyNames();
    if (!fs.existsSync(FMF_FRIEND_CACHE_PATH)) return names;

    const decrypted = await decryptCacheBuffer(fs.readFileSync(FMF_FRIEND_CACHE_PATH), fmfKey);
    if (!plainRecord(decrypted)) return names;
    const rawContacts = ownDataValue(decrypted, "contacts");
    if (!rawContacts.ok || !plainRecord(rawContacts.value)) return names;
    const contacts = rawContacts.value;

    for (const rawId of Object.keys(contacts)) {
        const rawInfo = ownDataValue(contacts, rawId);
        if (!rawInfo.ok || !plainRecord(rawInfo.value)) continue;
        const id = rawId.replace(/~+$/, "");
        const displayName = ownDataValue(rawInfo.value, "displayName");
        if (
            id &&
            displayName.ok &&
            typeof displayName.value === "string" &&
            displayName.value.length > 0
        ) {
            names[id] = displayName.value;
        }
    }

    return names;
};

import { isMinSonoma14_4 } from "./macosVersion";
import { ITEM_GROUPS_DATA_PATH } from "./paths";
import { readFindMyCacheRaw } from "./cacheReader";
import { FindMyKeyManager } from "./FindMyKeyManager";

/**
 * Reads Find My *item groups* — how AirTags/accessories are grouped (e.g. "Keys", "Backpack"),
 * with each group's name, role/emoji, and membership. Same `ItemGroups.data` cache + FMIP-key
 * decryption as {@link FindMyItemsReader}, but the entries are groups, not located devices, so they
 * are returned as raw objects (the client reads name/role/emoji/members). Degrades to [] on any
 * failure (file absent, keys not imported, wrong key, malformed).
 */
export class FindMyItemGroupsReader {
    readonly #path: string;
    readonly #encrypted: boolean;
    readonly #keys: Pick<FindMyKeyManager, "loadCacheKey">;

    constructor(
        filePath: string = ITEM_GROUPS_DATA_PATH,
        encrypted: boolean = isMinSonoma14_4(),
        keys: Pick<FindMyKeyManager, "loadCacheKey"> = FindMyKeyManager
    ) {
        this.#path = filePath;
        this.#encrypted = encrypted;
        this.#keys = keys;
    }

    read(): Promise<Record<string, unknown>[]> {
        return readFindMyCacheRaw(this.#path, this.#encrypted, this.#keys);
    }
}

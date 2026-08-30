import fs from "node:fs";
import { FindMyKeyManager } from "./FindMyKeyManager";
import { decryptCacheBuffer } from "./decrypt/cache";

type FindMyCacheKeySource = Pick<FindMyKeyManager, "loadCacheKey">;

/**
 * A located entry from an fmipcore cache (`Devices.data` = Apple devices, `Items.data` = items /
 * AirTags). Both files share this logical shape; the split is by source/endpoint, not field set.
 * `address` is the raw Apple address object (the app reads `mapItemFullAddressLabel` / `label`).
 */
export interface FindMyDevice {
    name: string | null;
    deviceModel: string | null;
    batteryLevel: number | null;
    coordinates: [number, number] | null;
    address: unknown;
    /** Richer fields surfaced from the same raw entry (additive; null when the source omits them). */
    id: string | null;
    /** Coarse battery state string ("high"/"medium"/"low"/... ) alongside the numeric level. */
    batteryStatus: string | null;
    /** When these coordinates were reported (unix ms), from the entry's location timestamp. */
    locationTimestamp: number | null;
    /** Horizontal accuracy in meters, if reported. */
    horizontalAccuracy: number | null;
    /** Apple's own staleness/quality flags for the fix. */
    isInaccurate: boolean | null;
    isOld: boolean | null;
}

/** Read a number field defensively (Apple sometimes stores numerics as strings). */
function num(v: unknown): number | null {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    return null;
}
function str(v: unknown): string | null {
    return typeof v === "string" ? v : null;
}
function boolOrNull(v: unknown): boolean | null {
    return typeof v === "boolean" ? v : null;
}

/** The decrypted cache root may be an array or wrap one under a known key. */
function coerceArray(raw: unknown): unknown[] {
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") {
        const o = raw as Record<string, unknown>;
        for (const k of ["items", "devices", "groups", "itemGroups", "content", "payload"]) {
            if (Array.isArray(o[k])) return o[k] as unknown[];
        }
    }
    return [];
}

function mapEntry(d: unknown): FindMyDevice {
    const dev = (d ?? {}) as Record<string, unknown>;
    const loc = dev["location"] as Record<string, unknown> | undefined;
    const coordinates =
        loc && typeof loc["latitude"] === "number" && typeof loc["longitude"] === "number"
            ? ([loc["latitude"], loc["longitude"]] as [number, number])
            : null;
    // Apple stores the fix timestamp in ms under `timeStamp` (occasionally `timestamp`).
    const locationTimestamp = loc ? (num(loc["timeStamp"]) ?? num(loc["timestamp"])) : null;
    return {
        name: str(dev["name"]),
        deviceModel: str(dev["deviceModel"]),
        batteryLevel: num(dev["batteryLevel"]),
        coordinates,
        // Pass the address object through verbatim; the client picks the display label.
        address: dev["address"] ?? null,
        // Additive richer fields (null when absent, so the wire shape only grows).
        id: str(dev["id"]) ?? str(dev["baUUID"]),
        batteryStatus: str(dev["batteryStatus"]),
        locationTimestamp,
        horizontalAccuracy: loc ? num(loc["horizontalAccuracy"]) : null,
        isInaccurate: loc ? boolOrNull(loc["isInaccurate"]) : null,
        isOld: loc ? boolOrNull(loc["isOld"]) : null
    };
}

/**
 * Read an fmipcore `.data` cache (Devices or Items) and map it to located entries. On macOS 14.4+
 * (`encrypted`) it decrypts with the imported FMIP key (ChaCha20); below it reads plaintext JSON.
 * Best-effort: any failure (file absent, key not imported, wrong key, malformed) → empty list.
 */
export async function readFindMyCache(
    filePath: string,
    encrypted: boolean,
    keys: FindMyCacheKeySource = FindMyKeyManager
): Promise<FindMyDevice[]> {
    return (await readFindMyCacheRaw(filePath, encrypted, keys)).map(mapEntry);
}

/**
 * Like {@link readFindMyCache} but returns the RAW coerced entries without the device mapping —
 * for caches whose entries aren't located devices (e.g. `ItemGroups.data`, whose entries carry
 * group name / role / emoji / membership). Same decrypt + degrade-to-empty semantics.
 */
export async function readFindMyCacheRaw(
    filePath: string,
    encrypted: boolean,
    keys: FindMyCacheKeySource = FindMyKeyManager
): Promise<Record<string, unknown>[]> {
    let buffer: Buffer;
    try {
        buffer = fs.readFileSync(filePath);
    } catch {
        return [];
    }

    let parsed: unknown;
    if (encrypted) {
        const key = await keys.loadCacheKey("FMIP");
        if (!key) return []; // keys not imported yet
        try {
            parsed = await decryptCacheBuffer(buffer, key);
        } catch {
            return [];
        } finally {
            key.fill(0);
        }
    } else {
        try {
            parsed = JSON.parse(buffer.toString("utf8"));
        } catch {
            return [];
        }
    }

    return coerceArray(parsed).map(e => (e && typeof e === "object" ? (e as Record<string, unknown>) : {}));
}

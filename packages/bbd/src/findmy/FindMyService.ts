import fs from "node:fs";
import { z } from "zod";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { PrivateApiTransport } from "../private-api/PrivateApiTransport";
import { callPrivateApi } from "../private-api/call";
import { isMinSonoma14_4 } from "./macosVersion";
import { FindMyKeyManager } from "./FindMyKeyManager";
import { FMF_FRIEND_CACHE_PATH, LOCAL_STORAGE_DB_PATH } from "./paths";
import { readFriendLocations, type RawFriendLocation } from "./decrypt/localStorageReader";
import { readFmfContacts } from "./decrypt/fmfReader";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 30_000;

function boundedShutdownTimeout(value: number | undefined): number {
    if (!Number.isFinite(value)) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
    return Math.max(1, Math.min(MAX_SHUTDOWN_TIMEOUT_MS, Math.trunc(value!)));
}

async function settlesWithin(task: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    return await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        void task.then(
            () => {
                clearTimeout(timer);
                resolve(true);
            },
            () => {
                clearTimeout(timer);
                resolve(true);
            }
        );
    });
}

export const FindMyFriendSchema = z
    .object({
        handle: z.string().nullable(),
        coordinates: z.tuple([z.number().finite(), z.number().finite()]).nullable(),
        longAddress: z.string().nullable().optional(),
        shortAddress: z.string().nullable().optional(),
        /** Display name (FMF cache) — the app reads this as the friend's `name`. */
        title: z.string().nullable().optional(),
        lastUpdated: z.number().finite().nullable().optional(),
        /** The app's normalizer reads snake_case `last_updated`. */
        last_updated: z.number().finite().nullable().optional()
    })
    .strict();

export type FindMyFriend = z.infer<typeof FindMyFriendSchema>;

const FindMyFriendListSchema = z.array(FindMyFriendSchema);

function admitFindMyFriends(value: unknown): FindMyFriend[] {
    try {
        const result = FindMyFriendListSchema.safeParse(value);
        if (result.success) return result.data;
    } catch {
        // Exotic detached values fail through the same fixed, nonreflective error below.
    }
    throw new Error("Find My friend locations failed validation");
}

/** Build a friend wire object from a decrypted coordinate row + the FMF display-name map. */
function buildFriend(raw: RawFriendLocation, names: Record<string, string>): FindMyFriend {
    const loc = raw.location ?? {};
    const lat = typeof loc.latitude === "number" ? loc.latitude : null;
    const lng = typeof loc.longitude === "number" ? loc.longitude : null;
    const ownTitle = Object.hasOwn(names, raw.findMyId) ? names[raw.findMyId] : undefined;

    // timestamp may be a plist Date, seconds, or ms — normalize to ms.
    const ts = loc.timestamp;
    let last: number | null = null;
    if (ts instanceof Date) last = ts.getTime();
    else if (typeof ts === "number") last = ts > 1e12 ? ts : Math.round(ts * 1000);

    return {
        handle: raw.handle ?? null,
        title: ownTitle ?? raw.handle ?? raw.findMyId,
        coordinates: lat != null && lng != null ? [lat, lng] : null,
        // Addresses aren't persisted in the friend cache (only coords); clients geocode.
        longAddress: null,
        shortAddress: null,
        last_updated: last,
        lastUpdated: last
    };
}

/**
 * FindMy *friends*. On **macOS 14.4+** we read and decrypt `LocalStorage.db` (coordinates) joined
 * with the FMF cache (display names). The older-macOS compatibility branch depended on the retired
 * Private API helper and is unavailable in production. Results are cached so GET remains cheap.
 */
export class FindMyService {
    readonly #transport: PrivateApiTransport;
    readonly #logger: Logger;
    readonly #encrypted: boolean;
    readonly #intervalMs: number;
    readonly #shutdownTimeoutMs: number;
    readonly #keys: Pick<FindMyKeyManager, "loadLocalStorageKey" | "loadCacheKey">;
    readonly #privateTemporaryDirectory: string;
    readonly #localStorageDbPath: string;
    readonly #fmfFriendCachePath: string;
    #cache: FindMyFriend[] = [];
    #timer: ReturnType<typeof setTimeout> | null = null;
    #activeBackgroundRefresh: Promise<void> | null = null;
    #pendingBackgroundGeneration: number | null = null;
    #backgroundDrain: { refresh: Promise<void>; promise: Promise<void> } | null = null;
    #generation = 0;
    #stopped = true;

    constructor(
        transport: PrivateApiTransport,
        logger: Logger,
        privateTemporaryDirectory: string,
        encrypted: boolean = isMinSonoma14_4(),
        intervalMs: number = 5 * 60_000,
        shutdownTimeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS,
        keys: Pick<FindMyKeyManager, "loadLocalStorageKey" | "loadCacheKey"> = FindMyKeyManager,
        localStorageDbPath: string = LOCAL_STORAGE_DB_PATH,
        fmfFriendCachePath: string = FMF_FRIEND_CACHE_PATH
    ) {
        this.#transport = transport;
        this.#logger = logger.child({ component: "FindMyService" });
        // macOS 14.4+ decrypts the cache; the older compatibility branch is retired in production.
        this.#encrypted = encrypted;
        this.#intervalMs = intervalMs;
        this.#shutdownTimeoutMs = boundedShutdownTimeout(shutdownTimeoutMs);
        this.#keys = keys;
        this.#privateTemporaryDirectory = privateTemporaryDirectory;
        this.#localStorageDbPath = localStorageDbPath;
        this.#fmfFriendCachePath = fmfFriendCachePath;
    }

    /**
     * Warm the friends cache at boot, then re-refresh on an interval, so GET /findmy/friends is
     * populated without a client first POSTing /friends/refresh. Best-effort + non-throwing: a
     * missing LocalStorage key (macOS 14.4+) or unavailable retired transport must NOT fail the daemon's
     * Supervisor.start(). Self-re-arms via setTimeout (like CloudflareDdns) so a slow refresh
     * can't overlap itself. Idempotent — a second start() while running is a no-op.
     */
    start(): void {
        if (!this.#stopped) return;
        this.#stopped = false;
        const generation = ++this.#generation;
        this.#beginBackgroundRefresh(generation);
    }

    /** Background lifecycle admission only; refresh and data outcomes remain best-effort. */
    isBackgroundRefreshActive(): boolean {
        return !this.#stopped;
    }

    stop(): Promise<void> {
        if (!this.#stopped) {
            this.#stopped = true;
            this.#generation += 1;
        }
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = null;
        this.#pendingBackgroundGeneration = null;
        // Public refreshFriends() calls are request-owned and awaited by their caller. This service
        // barrier owns only work admitted by start(), so concurrent manual requests cannot overwrite
        // or extend the background lifecycle promise.
        const activeBackgroundRefresh = this.#activeBackgroundRefresh;
        if (!activeBackgroundRefresh) return Promise.resolve();
        const currentDrain = this.#backgroundDrain;
        if (currentDrain?.refresh === activeBackgroundRefresh) return currentDrain.promise;

        const drain = this.#drainBackgroundRefresh(activeBackgroundRefresh).finally(() => {
            if (this.#backgroundDrain?.promise === drain) this.#backgroundDrain = null;
        });
        this.#backgroundDrain = { refresh: activeBackgroundRefresh, promise: drain };
        return drain;
    }

    /** On-demand refresh owned and awaited by the calling HTTP operation, not the background timer. */
    async refreshFriends(): Promise<FindMyFriend[]> {
        const friends = await this.#loadFriends();
        this.#cache = friends;
        return friends;
    }

    getFriends(): FindMyFriend[] {
        return this.#cache;
    }

    #beginBackgroundRefresh(generation: number): void {
        if (this.#stopped || generation !== this.#generation) return;

        // A caller may restart without awaiting stop(). Do not overlap the old generation; queue
        // this generation's first refresh behind the admitted work and re-check its identity there.
        const admittedRefresh = this.#activeBackgroundRefresh;
        if (admittedRefresh) {
            this.#pendingBackgroundGeneration = generation;
            return;
        }

        const work = this.#runBackgroundRefresh(generation);
        const tracked = work.finally(() => {
            this.#finishBackgroundRefresh(tracked, generation);
        });
        this.#activeBackgroundRefresh = tracked;
        // #runBackgroundRefresh contains dependency failures, so this tracked lifecycle promise
        // resolves after cleanup and is safe for stop() to await.
        void tracked;
    }

    async #runBackgroundRefresh(generation: number): Promise<void> {
        try {
            const isCurrent = (): boolean => !this.#stopped && generation === this.#generation;
            const friends = await this.#loadFriends(isCurrent);
            if (isCurrent()) this.#cache = friends;
        } catch (ex) {
            if (!this.#stopped && generation === this.#generation) {
                this.#logger.debug(`FindMy friends refresh failed; ${formatSafeErrorMetadata(ex)}`);
            }
        }
    }

    #finishBackgroundRefresh(tracked: Promise<void>, generation: number): void {
        if (this.#activeBackgroundRefresh !== tracked) return;
        this.#activeBackgroundRefresh = null;
        const pendingGeneration = this.#pendingBackgroundGeneration;
        this.#pendingBackgroundGeneration = null;
        if (pendingGeneration !== null) {
            this.#beginBackgroundRefresh(pendingGeneration);
            return;
        }
        if (this.#stopped || generation !== this.#generation) return;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            this.#beginBackgroundRefresh(generation);
        }, this.#intervalMs);
        this.#timer.unref?.();
    }

    async #drainBackgroundRefresh(refresh: Promise<void>): Promise<void> {
        if (await settlesWithin(refresh, this.#shutdownTimeoutMs)) return;

        let pendingGeneration: number | null = null;
        if (this.#activeBackgroundRefresh === refresh) {
            this.#activeBackgroundRefresh = null;
            pendingGeneration = this.#pendingBackgroundGeneration;
            this.#pendingBackgroundGeneration = null;
        }
        this.#logger.warn("FindMy background refresh drain timed out; result=detached");
        if (pendingGeneration !== null) this.#beginBackgroundRefresh(pendingGeneration);
        throw new Error("Find My background refresh shutdown did not complete");
    }

    async #loadFriends(shouldReport: () => boolean = () => true): Promise<FindMyFriend[]> {
        if (this.#encrypted) {
            return this.#refreshFromCache(shouldReport);
        }

        const res = await callPrivateApi(this.#transport, "refresh-findmy-friends", {});
        const locations = res.data?.["locations"];
        const friends = Array.isArray(locations) ? admitFindMyFriends(locations) : [];
        if (shouldReport()) {
            this.#logger.debug(`refreshed ${friends.length} FindMy friend(s) via compatibility transport`);
        }
        return friends;
    }

    async #refreshFromCache(shouldReport: () => boolean): Promise<FindMyFriend[]> {
        const lsKey = this.#keys.loadLocalStorageKey();
        if (!lsKey) {
            if (shouldReport()) {
                this.#logger.debug("FindMy LocalStorage key not imported — cannot read friends on macOS 14.4+");
            }
            return [];
        }
        try {
            if (!fs.existsSync(this.#localStorageDbPath)) {
                if (shouldReport()) this.#logger.debug("FindMy LocalStorage.db not found");
                return [];
            }

            let raw: RawFriendLocation[];
            try {
                raw = readFriendLocations(lsKey, this.#privateTemporaryDirectory, this.#localStorageDbPath);
            } catch (ex) {
                if (shouldReport()) {
                    this.#logger.debug(`FindMy friends decryption failed; ${formatSafeErrorMetadata(ex)}`);
                }
                return [];
            }

            let names = Object.create(null) as Record<string, string>;
            const fmfKey = await this.#keys.loadCacheKey("FMF");
            if (fmfKey) {
                try {
                    names = await readFmfContacts(fmfKey, this.#fmfFriendCachePath);
                } catch {
                    // best effort — names are optional
                } finally {
                    fmfKey.fill(0);
                }
            }

            const friends = admitFindMyFriends(raw.map(r => buildFriend(r, names)));
            if (shouldReport()) this.#logger.debug(`decrypted ${friends.length} FindMy friend(s) from cache`);
            return friends;
        } finally {
            lsKey.fill(0);
        }
    }
}

import { z } from "zod";
import {
    AdminDashboardOperations,
    FIND_MY_KEYS_IMPORT_FIXTURE,
    FIND_MY_KEYS_STATUS_FIXTURE,
    type ImportFindMyKeysResult,
    type FindMyKeysStatus
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { FindMyFriendSchema, type FindMyService } from "../../findmy/FindMyService";
import type { FindMyDevicesReader } from "../../findmy/FindMyDevicesReader";
import type { FindMyItemsReader } from "../../findmy/FindMyItemsReader";
import type { FindMyItemGroupsReader } from "../../findmy/FindMyItemGroupsReader";
import type { FindMyLauncher } from "../../findmy/FindMyLauncher";
import { FindMyKeyManager } from "../../findmy/FindMyKeyManager";

const NoInput = z.object({}).passthrough();
const StrictNoInput = z.object({}).strict();
const CoordinatesSchema = z.tuple([z.number().finite(), z.number().finite()]);
const DeviceSchema = z.object({
    name: z.string().nullable(),
    deviceModel: z.string().nullable(),
    batteryLevel: z.number().finite().nullable(),
    coordinates: CoordinatesSchema.nullable(),
    // Optional as it always was: Zod 4 requires a bare z.unknown() key to be present.
    address: z.unknown().optional(),
    id: z.string().nullable(),
    batteryStatus: z.string().nullable(),
    locationTimestamp: z.number().finite().nullable(),
    horizontalAccuracy: z.number().finite().nullable(),
    isInaccurate: z.boolean().nullable(),
    isOld: z.boolean().nullable()
}).strict();
const FriendsResultSchema = z.object({ friends: z.array(FindMyFriendSchema) }).strict();
const DevicesResultSchema = z.object({ devices: z.array(DeviceSchema) }).strict();
const ItemsResultSchema = z.object({ items: z.array(DeviceSchema) }).strict();
const ItemGroupsResultSchema = z.object({
    itemGroups: z.array(z.record(z.string(), z.unknown()))
}).strict();

const FINDMY_REFRESH_UNAVAILABLE_MESSAGE = "Find My could not be launched. Try again in a moment.";
const FINDMY_REFRESH_UNAVAILABLE_ERROR = {
    status: 503,
    description: "Find My.app could not be launched to request fresh device or item coordinates.",
    type: "findmy_refresh_unavailable",
    retryable: true,
    exampleMessage: FINDMY_REFRESH_UNAVAILABLE_MESSAGE,
    fallbackMessage: FINDMY_REFRESH_UNAVAILABLE_MESSAGE
} as const satisfies OperationErrorContract;

class FindMyRefreshUnavailableError extends Error {
    readonly status = FINDMY_REFRESH_UNAVAILABLE_ERROR.status;
    readonly type = FINDMY_REFRESH_UNAVAILABLE_ERROR.type;
    readonly retryable = FINDMY_REFRESH_UNAVAILABLE_ERROR.retryable;

    constructor() {
        super(FINDMY_REFRESH_UNAVAILABLE_MESSAGE);
        this.name = "FindMyRefreshUnavailableError";
    }
}

export interface FindMyOperationDeps {
    findmy: FindMyService;
    /** Apple devices (Devices.data). */
    devices: FindMyDevicesReader;
    /** Items / AirTags (Items.data). */
    items: FindMyItemsReader;
    /** AirTag item groups (ItemGroups.data). */
    itemGroups: FindMyItemGroupsReader;
    /**
     * Launches Find My.app to force Apple to rewrite fresh coordinates (the only lever on 14.4+).
     * Optional so a server/tests without it still expose the cached read endpoints. Manual force-
     * refresh operations truthfully return a retryable 503 when launch is unavailable.
     */
    launcher?: FindMyLauncher;
    /** Shared reader used by the typed status route and retained compatibility channel. */
    keyStatusReader?: FindMyKeyStatusReader;
    /** Process-wide serialized importer shared by the typed route and retained compatibility channel. */
    keyImporter?: FindMyKeyImportCoordinator;
}

export interface FindMyKeyStatusReader {
    getStatus(): Promise<FindMyKeysStatus>;
}

export interface FindMyKeyImporter {
    importFromDir(sourceDir: string): Promise<ImportFindMyKeysResult>;
}

export type FindMyKeyImportCoordinator = FindMyKeyImporter;

class FindMyKeyImportError extends Error {
    constructor() {
        super("Find My key import failed");
        this.name = "FindMyKeyImportError";
    }
}

/** Serialize imports without coalescing distinct folder choices; a rejected job never poisons the queue. */
export function createFindMyKeyImportCoordinator(
    importer: FindMyKeyImporter
): FindMyKeyImportCoordinator {
    let tail: Promise<void> = Promise.resolve();
    return {
        importFromDir(sourceDir) {
            const current = tail.then(async () => {
                try {
                    return await importer.importFromDir(sourceDir);
                } catch {
                    throw new FindMyKeyImportError();
                }
            });
            tail = current.then(() => undefined, () => undefined);
            return current;
        }
    };
}

async function requireConfirmedLaunch(launcher: FindMyLauncher | undefined): Promise<void> {
    if (launcher === undefined || !(await launcher.refresh())) {
        throw new FindMyRefreshUnavailableError();
    }
}

export function buildFindMyOperations(deps: FindMyOperationDeps): Operation[] {
    const keyStatus = AdminDashboardOperations.getFindMyKeyStatus;
    const keyImport = AdminDashboardOperations.importFindMyKeys;
    const keyStatusReader = deps.keyStatusReader ?? FindMyKeyManager;
    const keyImporter = deps.keyImporter ?? createFindMyKeyImportCoordinator(FindMyKeyManager);
    return [
        defineContractOperation({
            name: keyStatus.name,
            method: keyStatus.method,
            path: keyStatus.path,
            auth: true,
            deviceScopes: ["server:read"],
            input: StrictNoInput,
            outputSchema: keyStatus.outputSchema,
            summary: "Find My decryption key presence and structural validity",
            examples: [{ name: "mixed-key-status", input: {}, output: FIND_MY_KEYS_STATUS_FIXTURE }],
            handler: () => keyStatusReader.getStatus()
        }),
        defineContractOperation({
            name: keyImport.name,
            method: keyImport.method,
            path: keyImport.path,
            auth: true,
            adminOnly: true,
            input: keyImport.inputSchema,
            outputSchema: keyImport.outputSchema,
            summary: "Validate and independently replace Find My decryption keys from a selected folder",
            examples: [{
                name: "mixed-import-result",
                input: { sourceDir: "/Users/example/findmy-key-extractor/keys" },
                output: FIND_MY_KEYS_IMPORT_FIXTURE
            }],
            handler: (_ctx, input) => keyImporter.importFromDir(input.sourceDir)
        }),
        defineContractOperation({
            name: "get-findmy-friends",
            method: "GET",
            path: "/api/v1/findmy/friends",
            auth: true,
            input: NoInput,
            outputSchema: FriendsResultSchema,
            summary: "Cached FindMy friend locations",
            examples: [{ name: "cached-friends", input: {}, output: { friends: [] } }],
            handler: () => ({ friends: deps.findmy.getFriends() })
        }),
        defineContractOperation({
            name: "refresh-findmy-friends",
            method: "POST",
            path: "/api/v1/findmy/friends/refresh",
            auth: true,
            input: NoInput,
            outputSchema: FriendsResultSchema,
            summary: "Refresh Find My friends from the local encrypted cache on macOS 14.4+",
            examples: [{ name: "refreshed-friends", input: {}, output: { friends: [] } }],
            handler: async () => ({ friends: await deps.findmy.refreshFriends() })
        }),
        defineContractOperation({
            name: "get-findmy-devices",
            method: "GET",
            path: "/api/v1/findmy/devices",
            auth: true,
            input: NoInput,
            outputSchema: DevicesResultSchema,
            summary: "FindMy Apple devices from the local cache (decrypted on macOS 14.4+)",
            examples: [{ name: "cached-devices", input: {}, output: { devices: [] } }],
            handler: async () => ({ devices: await deps.devices.read() })
        }),
        defineContractOperation({
            name: "get-findmy-items",
            method: "GET",
            path: "/api/v1/findmy/items",
            auth: true,
            input: NoInput,
            outputSchema: ItemsResultSchema,
            summary: "FindMy items / AirTags from the local cache (decrypted on macOS 14.4+)",
            examples: [{ name: "cached-items", input: {}, output: { items: [] } }],
            handler: async () => ({ items: await deps.items.read() })
        }),
        defineContractOperation({
            name: "get-findmy-item-groups",
            method: "GET",
            path: "/api/v1/findmy/item-groups",
            auth: true,
            input: NoInput,
            outputSchema: ItemGroupsResultSchema,
            summary: "FindMy AirTag item groups from the local cache (decrypted on macOS 14.4+)",
            examples: [{ name: "cached-item-groups", input: {}, output: { itemGroups: [] } }],
            handler: async () => ({ itemGroups: await deps.itemGroups.read() })
        }),
        defineContractOperation({
            name: "refresh-findmy-devices",
            method: "POST",
            path: "/api/v1/findmy/devices/refresh",
            auth: true,
            input: NoInput,
            outputSchema: DevicesResultSchema,
            errors: [FINDMY_REFRESH_UNAVAILABLE_ERROR],
            summary: "Force fresh device coordinates by briefly launching Find My.app, then re-read",
            examples: [{ name: "refreshed-devices", input: {}, output: { devices: [] } }],
            handler: async () => {
                await requireConfirmedLaunch(deps.launcher);
                return { devices: await deps.devices.read() };
            }
        }),
        defineContractOperation({
            name: "refresh-findmy-items",
            method: "POST",
            path: "/api/v1/findmy/items/refresh",
            auth: true,
            input: NoInput,
            outputSchema: ItemsResultSchema,
            errors: [FINDMY_REFRESH_UNAVAILABLE_ERROR],
            summary: "Force fresh item/AirTag coordinates by briefly launching Find My.app, then re-read",
            examples: [{ name: "refreshed-items", input: {}, output: { items: [] } }],
            handler: async () => {
                await requireConfirmedLaunch(deps.launcher);
                return { items: await deps.items.read() };
            }
        })
    ];
}

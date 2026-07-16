import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { FindMyService } from "../../findmy/FindMyService";
import type { FindMyDevicesReader } from "../../findmy/FindMyDevicesReader";
import type { FindMyItemsReader } from "../../findmy/FindMyItemsReader";
import type { FindMyItemGroupsReader } from "../../findmy/FindMyItemGroupsReader";
import type { FindMyLauncher } from "../../findmy/FindMyLauncher";

const NoInput = z.object({}).passthrough();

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
     * Optional so a server/tests without it still expose the read endpoints; the refresh ops then
     * just re-read whatever Apple last cached.
     */
    launcher?: FindMyLauncher;
}

export function buildFindMyOperations(deps: FindMyOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "get-findmy-friends",
            method: "GET",
            path: "/api/v1/findmy/friends",
            auth: true,
            input: NoInput,
            summary: "Cached FindMy friend locations",
            handler: () => ({ friends: deps.findmy.getFriends() })
        }),
        defineOperation({
            name: "refresh-findmy-friends",
            method: "POST",
            path: "/api/v1/findmy/friends/refresh",
            auth: true,
            input: NoInput,
            summary: "Refresh FindMy friends via the Private API",
            handler: async () => ({ friends: await deps.findmy.refreshFriends() })
        }),
        defineOperation({
            name: "get-findmy-devices",
            method: "GET",
            path: "/api/v1/findmy/devices",
            auth: true,
            input: NoInput,
            summary: "FindMy Apple devices from the local cache (decrypted on macOS 14.4+)",
            handler: async () => ({ devices: await deps.devices.read() })
        }),
        defineOperation({
            name: "get-findmy-items",
            method: "GET",
            path: "/api/v1/findmy/items",
            auth: true,
            input: NoInput,
            summary: "FindMy items / AirTags from the local cache (decrypted on macOS 14.4+)",
            handler: async () => ({ items: await deps.items.read() })
        }),
        defineOperation({
            name: "get-findmy-item-groups",
            method: "GET",
            path: "/api/v1/findmy/item-groups",
            auth: true,
            input: NoInput,
            summary: "FindMy AirTag item groups from the local cache (decrypted on macOS 14.4+)",
            handler: async () => ({ itemGroups: await deps.itemGroups.read() })
        }),
        defineOperation({
            name: "refresh-findmy-devices",
            method: "POST",
            path: "/api/v1/findmy/devices/refresh",
            auth: true,
            input: NoInput,
            summary: "Force fresh device coordinates by briefly launching Find My.app, then re-read",
            handler: async () => {
                // Best-effort: if no launcher is wired we can't force Apple to refresh, so this
                // degrades to a plain re-read of the last-cached coordinates.
                await deps.launcher?.refresh();
                return { devices: await deps.devices.read() };
            }
        }),
        defineOperation({
            name: "refresh-findmy-items",
            method: "POST",
            path: "/api/v1/findmy/items/refresh",
            auth: true,
            input: NoInput,
            summary: "Force fresh item/AirTag coordinates by briefly launching Find My.app, then re-read",
            handler: async () => {
                await deps.launcher?.refresh();
                return { items: await deps.items.read() };
            }
        })
    ];
}

/**
 * Closed preload bridge for the daemon-backed BrowserWindow.
 *
 * Renderer code receives no bearer/session credential and no arbitrary IPC channel.
 * The main process validates these two typed request families again at runtime.
 */
import { contextBridge, ipcRenderer } from "electron";
import type {
    AdminShellInputByChannel,
    AdminShellResultByChannel
} from "@bluebubbles/admin-contract";
import { RENDERER_BRIDGE_CHANNELS } from "./rendererBridgeChannels";
import type {
    BridgeHttpResponse,
    PrivilegedRouteMethod,
    ShellChannel
} from "./rendererBridgePolicy";
import {
    parseRendererLogEntry,
    type RendererLogEntry
} from "./rendererLogPolicy";

type LogListener = (data: RendererLogEntry) => void;
let activeLogListener: ((_event: Electron.IpcRendererEvent, data: unknown) => void) | null = null;

const bridge = Object.freeze({
    shell: <Channel extends ShellChannel>(
        channel: Channel,
        data: AdminShellInputByChannel[Channel]
    ): Promise<AdminShellResultByChannel[Channel]> =>
        ipcRenderer.invoke(RENDERER_BRIDGE_CHANNELS.shell, { channel, data }) as
            Promise<AdminShellResultByChannel[Channel]>,
    adminRoute: (
        method: PrivilegedRouteMethod,
        path: string,
        data?: unknown
    ): Promise<BridgeHttpResponse> => ipcRenderer.invoke(
        RENDERER_BRIDGE_CHANNELS.adminRoute,
        { method, path, data }
    ),
    onLog: (listener: LogListener): void => {
        if (typeof listener !== "function") return;
        if (activeLogListener) {
            ipcRenderer.removeListener(RENDERER_BRIDGE_CHANNELS.newLog, activeLogListener);
        }
        const wrapped = (_event: Electron.IpcRendererEvent, data: unknown): void => {
            const item = parseRendererLogEntry(data);
            if (item) listener(item);
        };
        activeLogListener = wrapped;
        ipcRenderer.on(RENDERER_BRIDGE_CHANNELS.newLog, wrapped);
    },
    offLog: (): void => {
        if (!activeLogListener) return;
        ipcRenderer.removeListener(RENDERER_BRIDGE_CHANNELS.newLog, activeLogListener);
        activeLogListener = null;
    }
});

contextBridge.exposeInMainWorld("bbShell", bridge);

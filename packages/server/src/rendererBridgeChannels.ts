/** Physical IPC names shared exclusively by the trusted Electron main and preload processes. */
export const RENDERER_BRIDGE_CHANNELS = Object.freeze({
    shell: "bridge:shell",
    adminRoute: "bridge:admin-route",
    newLog: "bridge:new-log"
} as const);

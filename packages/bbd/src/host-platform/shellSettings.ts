import type { Config } from "../config/configSchema";

/**
 * The subset of config that only the Electron SHELL can act on (dock/window/OS behaviors the
 * headless daemon has no way to apply). The daemon reads these from its config and reports them
 * to the shell in the `ready` message it posts on boot; the shell applies them when it creates
 * the window. Config keys are camelCase here (the admin `set-config` handler snake→camelCases the
 * UI's `hide_dock_icon` etc. before they land in the store).
 */

export interface ShellSettings {
    /** Hide the app's Dock icon (menubar-only style). Applied at launch. */
    hideDockIcon: boolean;
    /** Start with the window minimized instead of shown. */
    startMinimized: boolean;
    /**
     * Kept for compatibility only: the shell ignores it, because macOS no longer ships the lock tool
     * Gator used, so the dashboard no longer offers the switch.
     */
    autoLockMac: boolean;
}

/** Read the shell-relevant flags from a config record, defaulting each to false. */
export function readShellSettings(
    config: Pick<Config, "hideDockIcon" | "startMinimized" | "autoLockMac">
): ShellSettings {
    return {
        hideDockIcon: config.hideDockIcon === true,
        startMinimized: config.startMinimized === true,
        autoLockMac: config.autoLockMac === true
    };
}

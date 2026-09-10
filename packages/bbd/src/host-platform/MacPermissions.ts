import { createRequire } from "node:module";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

const nodeRequire = createRequire(import.meta.url);

export type MacPermissionStatus = "authorized" | "denied" | "restricted" | "not determined";

interface NodeMacPermissions {
    getAuthStatus(type: string): MacPermissionStatus;
    askForContactsAccess?(): Promise<MacPermissionStatus>;
    askForFullDiskAccess?(): void;
    askForAccessibilityAccess?(): void;
}

interface MacPermissionsOptions {
    logger?: Logger;
    load?: () => NodeMacPermissions;
}

function isMissingLoadCommandUuid(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return error.message.includes("missing LC_UUID load command");
}

export interface PermissionItem {
    name: string;
    pass: boolean;
}

/**
 * Thin wrapper over `node-mac-permissions` (loaded lazily via createRequire so the
 * typechecked core never statically depends on the native addon). If the addon is
 * unavailable, callers receive an explicit error instead of a false permission denial.
 */
export class MacPermissions {
    #mod: NodeMacPermissions | null | undefined;
    readonly #logger: Logger | undefined;
    readonly #loadModule: () => NodeMacPermissions;
    #loadError: unknown;

    constructor(options: MacPermissionsOptions = {}) {
        this.#logger = options.logger?.child({ component: "MacPermissions" });
        this.#loadModule =
            options.load ?? (() => nodeRequire("node-mac-permissions") as NodeMacPermissions);
    }

    #load(): NodeMacPermissions {
        if (this.#mod === undefined) {
            try {
                this.#mod = this.#loadModule();
            } catch (error) {
                this.#mod = null;
                this.#loadError = error;
                this.#logger?.error(
                    `macOS permission native addon failed to load; reason=${
                        isMissingLoadCommandUuid(error) ? "missing_lc_uuid" : "load_failed"
                    }; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
        if (this.#mod) return this.#mod;
        throw new Error("macOS permission status is unavailable", { cause: this.#loadError });
    }

    /** Raw status string ('authorized' | 'denied' | 'not determined' | 'restricted'). */
    status(type: string): MacPermissionStatus {
        const mod = this.#load();
        try {
            return mod.getAuthStatus(type);
        } catch (error) {
            this.#logger?.error(
                `macOS permission native status check failed; ${formatSafeErrorMetadata(error)}`
            );
            throw new Error("macOS permission status is unavailable", { cause: error });
        }
    }

    /** The list shape the UI renders: [{ name, pass }]. */
    list(): PermissionItem[] {
        return [
            { name: "Full Disk Access", pass: this.status("full-disk-access") === "authorized" },
            { name: "Accessibility", pass: this.status("accessibility") === "authorized" },
            { name: "Contacts", pass: this.status("contacts") === "authorized" }
        ];
    }

    contactStatus(): MacPermissionStatus {
        return this.status("contacts");
    }

    async requestContacts(): Promise<MacPermissionStatus> {
        const mod = this.#load();
        try {
            return mod.askForContactsAccess ? await mod.askForContactsAccess() : this.status("contacts");
        } catch (error) {
            this.#logger?.error(
                `macOS Contacts permission request failed; ${formatSafeErrorMetadata(error)}`
            );
            throw new Error("macOS Contacts permission request is unavailable", { cause: error });
        }
    }
}

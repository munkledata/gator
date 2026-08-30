/**
 * The small host boundary used by the bbd lifecycle.
 *
 * bbd is already Electron-free and runs through {@link HeadlessHostPlatform}.
 * The separate `@bluebubbles/server` process owns Electron's app/window lifecycle,
 * passes its paths and settings to `daemon-entry.ts`, and forks the built daemon.
 * Keeping this interface prevents core services from depending on either process
 * globals or Electron APIs.
 */

import os from "node:os";
import path from "node:path";

export interface HostPlatform {
    readonly kind: "electron" | "headless";
    /** Where mutable app data (config.db, themes, …) is stored. */
    userDataPath(): string;
    /** Where logs are written. */
    logsPath(): string;
    /** Register a graceful-shutdown hook and return its idempotent process-listener cleanup. */
    onBeforeQuit(handler: () => Promise<void> | void): () => void;
    /** Request process termination. */
    quit(code?: number): void;
}

const APP_DIR = "gator-server";

/** The production host implementation for the forked daemon and launchd use. */
export class HeadlessHostPlatform implements HostPlatform {
    readonly kind = "headless" as const;
    readonly #quitHandlers = new Set<() => Promise<void> | void>();
    #wired = false;
    #sigtermHandler: (() => void) | null = null;
    #sigintHandler: (() => void) | null = null;

    userDataPath(): string {
        return path.join(os.homedir(), "Library", "Application Support", APP_DIR);
    }

    logsPath(): string {
        return path.join(os.homedir(), "Library", "Logs", APP_DIR);
    }

    onBeforeQuit(handler: () => Promise<void> | void): () => void {
        this.#quitHandlers.add(handler);
        if (!this.#wired) {
            this.#wired = true;
            const run = async (): Promise<void> => {
                for (const h of [...this.#quitHandlers]) {
                    try {
                        await h();
                    } catch {
                        /* a failing shutdown hook must not block the others */
                    }
                }
            };
            this.#sigtermHandler = () => void run().finally(() => process.exit(0));
            this.#sigintHandler = () => void run().finally(() => process.exit(0));
            process.once("SIGTERM", this.#sigtermHandler);
            process.once("SIGINT", this.#sigintHandler);
        }

        let removed = false;
        return () => {
            if (removed) return;
            removed = true;
            this.#quitHandlers.delete(handler);
            if (this.#quitHandlers.size !== 0) return;
            if (this.#sigtermHandler) process.removeListener("SIGTERM", this.#sigtermHandler);
            if (this.#sigintHandler) process.removeListener("SIGINT", this.#sigintHandler);
            this.#sigtermHandler = null;
            this.#sigintHandler = null;
            this.#wired = false;
        };
    }

    quit(code = 0): void {
        process.exit(code);
    }
}

// `kind` retains "electron" for injected/test HostPlatform implementations and
// backwards compatibility. Production bbd does not provide or need an Electron
// adapter; the Electron shell remains outside this package.

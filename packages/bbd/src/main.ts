import { startBbdBackend } from "./backend";
import { handleBbdStartupFailure } from "./bootstrap/startupFailure";
import { excludeFromBackups } from "./host-platform/backupExclusion";

/**
 * Headless entrypoint — no Electron. Boots the full backend with default paths and
 * waits on the supervised {@link Daemon}. The Electron shell uses {@link file://./daemon-entry.ts}
 * instead, which injects the host-owned paths, local authorization, and bundled UI directory.
 */
Promise.resolve()
    .then(() =>
        startBbdBackend({
            backupExcluder: excludeFromBackups
        })
    )
    .catch(handleBbdStartupFailure);

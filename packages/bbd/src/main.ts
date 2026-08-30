import { startBbdBackend } from "./backend";
import { handleBbdStartupFailure } from "./bootstrap/startupFailure";
import { parseLegacyQueryAuthSetting } from "./api/authCompatibility";
import { excludeFromBackups } from "./host-platform/backupExclusion";

/**
 * Headless entrypoint — no Electron. Boots the full backend with default paths and
 * waits on the supervised {@link Daemon}. The Electron shell uses {@link file://./daemon-entry.ts}
 * instead, which injects the host-owned paths, local authorization, and bundled UI directory.
 */
Promise.resolve()
    .then(() =>
        startBbdBackend({
            legacyQueryAuth: parseLegacyQueryAuthSetting(process.env.BBD_LEGACY_QUERY_AUTH),
            backupExcluder: excludeFromBackups
        })
    )
    .catch(handleBbdStartupFailure);

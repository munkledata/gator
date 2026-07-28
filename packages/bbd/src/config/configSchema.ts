import { z } from "zod";

/**
 * The declarative config schema.
 *
 * Replaces the legacy `handleConfigUpdate` chain and the stringly-typed config DB
 * with one validated, defaulted, typed source of truth. Reading config that has
 * been `parse`d guarantees every field is present and correctly typed; the reconcile
 * loop (ConfigService) diffs and broadcasts changes.
 */

export const ProviderNameSchema = z.enum(["fcm", "webpush"]);

const NotificationsConfigShape = z
    .object({
        /**
         * The default provider new devices register against. **FCM** (Firebase Cloud
         * Messaging) is the push path for the BlueBubbles app, delivered via the HTTP
         * v1 API from an uploaded service account. Web Push is an opt-in browser provider.
         */
        defaultProvider: ProviderNameSchema.default("fcm"),
        fcm: z
            .object({
                enabled: z.boolean().default(true),
                /**
                 * The Firebase service-account JSON (HTTP v1). Holds a private key, so it
                 * is stripped from the authenticated config API (see coreOperations).
                 * Stored as the parsed object or the raw string; {@link parseServiceAccount}
                 * accepts either.
                 */
                serviceAccount: z.unknown().optional(),
                /**
                 * The user's own Google OAuth client (a "Desktop app" client ID, no secret)
                 * for the automatic setup flow. Optional: when unset, only the manual
                 * service-account upload is available.
                 */
                oauthClientId: z.string().optional(),
                /** Only needed if the OAuth client is a "Web application" type. */
                oauthClientSecret: z.string().optional()
            })
            .default({}),
        webpush: z
            .object({
                enabled: z.boolean().default(false),
                vapidPublicKey: z.string().optional(),
                vapidPrivateKey: z.string().optional(),
                vapidSubject: z.string().optional()
            })
            .default({})
    })
    .default({});

/**
 * Tolerate config persisted by an earlier build: a stored `defaultProvider` of
 * `"unifiedpush"` (the removed provider) would otherwise fail the enum and crash the
 * daemon on boot. Remap it to `"fcm"` and drop the dead `unifiedpush` sub-object
 * before validating.
 */
export const NotificationsConfigSchema = z.preprocess(val => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
        const v = { ...(val as Record<string, unknown>) };
        if (v.defaultProvider === "unifiedpush") v.defaultProvider = "fcm";
        delete v.unifiedpush;
        return v;
    }
    return val;
}, NotificationsConfigShape);

export const ConfigSchema = z
    .object({
        socketPort: z.number().int().min(1).max(65535).default(1234),
        serverAddress: z.string().default(""),
        password: z.string().default(""),
        autoCaffeinate: z.boolean().default(false),
        // Legacy on/off auto-start toggle. Superseded by `autoStartMethod` below (coerceLegacy
        // migrates a stored `autoStart: true` forward); kept so old configs still validate.
        autoStart: z.boolean().default(false),
        // "Auto Start Method" — the dropdown. The UI writes snake_case `auto_start_method`;
        // set-config camelCases it to `autoStartMethod`. 'unset' = off, 'login-item' = start at
        // login. (A former 'launch-agent'/crash-persistent option was removed — coerceLegacy folds
        // it into 'login-item'.) Consumed by AutoStartService (host-platform/autoStart.ts) via the
        // config-changed bus in backend.ts.
        autoStartMethod: z.enum(["unset", "login-item"]).default("unset"),
        enablePrivateApi: z.boolean().default(false),
        // FaceTime Private API — gates injecting the helper into FaceTime.app (separate
        // socket from Messages). Off by default so we don't launch FaceTime for users who
        // don't use the call features.
        enableFtPrivateApi: z.boolean().default(false),
        encryptComs: z.boolean().default(false),
        // Cloudflare tunnel was removed as an option; a legacy stored "cloudflare" is
        // coerced to "none" by parseConfig's preprocess so it can't fail the enum on boot.
        tunnelProvider: z.enum(["zrok", "lan", "none"]).default("none"),
        // Cloudflare dynamic DNS — keep a custom-domain A record pointed at the
        // server's current public IP (for a home/dynamic-IP server). Flat keys so the
        // UI's snake_case <-> camelCase mapping round-trips them like the other config.
        cloudflareDdnsEnabled: z.boolean().default(false),
        cloudflareDdnsApiToken: z.string().default(""),
        cloudflareDdnsRecord: z.string().default(""),
        cloudflareDdnsZone: z.string().default(""),
        cloudflareDdnsProxied: z.boolean().default(false),
        cloudflareDdnsIntervalSeconds: z.number().default(300),
        // Built-in TLS: when enabled, bbd serves HTTPS on tlsPort (0.0.0.0) for remote
        // clients, in addition to the loopback plain-HTTP listener for the local UI.
        tlsEnabled: z.boolean().default(false),
        tlsPort: z.number().int().min(1).max(65535).default(1235),
        // How the cert is sourced: a self-signed cert (default; triggers client trust
        // warnings), a real Let's Encrypt cert via the Cloudflare dns-01 challenge, or a
        // user-supplied cert/key on disk.
        tlsMode: z.enum(["self-signed", "letsencrypt", "custom"]).default("self-signed"),
        tlsCertPath: z.string().default(""),
        tlsKeyPath: z.string().default(""),
        // The certificate domain (CN/SAN). Empty -> derived from serverAddress's host.
        tlsDomain: z.string().default(""),
        // Let's Encrypt (dns-01): the account email and a staging toggle for testing.
        // Issuance reuses the Cloudflare DDNS token + zone for the _acme-challenge record.
        acmeEmail: z.string().default(""),
        acmeStaging: z.boolean().default(false),
        // RCS bridge (Google Messages web-pairing sidecar). Off by default — enabling it
        // spawns the supervised `gator-rcs` child (see rcs/RcsSidecarService.ts). rcsPingMinutes
        // is the libgm liveness-ping cadence handed to the sidecar (NotifyDittoActivity default 20).
        rcsEnabled: z.boolean().default(false),
        rcsPingMinutes: z.number().int().min(1).default(20),
        // The forward reconciler (rcs/RcsReconciler.ts) — the periodic "what does the phone have
        // that I don't?" sweep. DEFAULT FALSE ON PURPOSE: it is the first RCS component that
        // WRITES recovered history rather than only recording facts, so it ships dark and is
        // enabled by flipping this key. Turning it off again needs no redeploy and no restart of
        // anything else, which is the entire rollback plan for that phase.
        rcsReconcileEnabled: z.boolean().default(false),
        // Minutes between conversation-list discoveries. The sweep itself runs every 60s off
        // stored state; this only bounds how often we re-ask the phone for the conversation list.
        rcsDiscoveryMinutes: z.number().int().min(1).default(5),
        // Briefly launch Find My.app at startup so Apple refreshes the device/item coordinate
        // caches (the only lever on macOS 14.4+). The dashboard persists the snake_case
        // `open_findmy_on_startup`; this typed key is what the daemon reads.
        openFindmyOnStartup: z.boolean().default(false),
        // Message backup — periodic archive of chat.db snapshots, per-conversation JSON
        // exports, and incremental attachment copies to a local folder or an SMB share the
        // daemon mounts itself (message-backup/MessageBackupService.ts). Flat keys so the
        // UI's snake_case <-> camelCase mapping round-trips them like the other config.
        messageBackupEnabled: z.boolean().default(false),
        messageBackupDestinationType: z.enum(["folder", "smb"]).default("folder"),
        messageBackupFolderPath: z.string().default(""),
        // e.g. "smb://server/share" (a Windows-style "//server/share" is normalized on use).
        messageBackupSmbUrl: z.string().default(""),
        messageBackupSmbUsername: z.string().default(""),
        // Vaulted in the macOS Keychain (VaultedConfigStore) and stripped from every
        // config read path (sanitize.ts).
        messageBackupSmbPassword: z.string().default(""),
        messageBackupInterval: z.enum(["hourly", "daily", "weekly"]).default("daily"),
        messageBackupRetainSnapshots: z.number().int().min(1).default(7),
        // When on, tee log lines to a rolling on-disk file in the app's logs dir — the folder the
        // dashboard's "Open Log Location" button opens. Off by default (logs are otherwise in-memory
        // only and lost on restart). Applied at boot; toggling it takes effect on the next restart.
        persistLogs: z.boolean().default(false),
        // Accept client error-report uploads (POST /api/v1/error-reports) and write categorized
        // (fingerprinted) logs to <userData>/error-reports. Off by default — opt-in on the receiving
        // side (like persistLogs); the server advertises `supports_error_log_upload` = this flag, so
        // the app only uploads once the operator turns it on. Applied live (no restart).
        errorLogIngestionEnabled: z.boolean().default(false),
        notifications: NotificationsConfigSchema
    })
    // passthrough() keeps the wider legacy config surface (the UI reads ~40 snake_case
    // keys not in this typed core) so get/set-config round-trip them — e.g. the setup
    // flow's `tutorial_is_done`, zrok keys, fcm config, poll interval, auto_* flags.
    .passthrough()
    .default({});

export type Config = z.infer<typeof ConfigSchema>;
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;

/** The fully-defaulted config (parsing an empty object yields every default). */
export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

/** Coerce removed/renamed enum values from older builds before validation. */
function coerceLegacy(input: unknown): unknown {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const v = { ...(input as Record<string, unknown>) };
        // Cloudflare tunnel was removed as an option.
        if (v.tunnelProvider === "cloudflare") v.tunnelProvider = "none";
        // Auto-start method migration (the boolean `autoStart` toggle became `autoStartMethod`):
        // (1) The 'launch-agent' (crash-persistent) option was removed — fold it into 'login-item'
        //     so a user who had it keeps auto-starting at login, just without the KeepAlive relaunch.
        if (v.autoStartMethod === "launch-agent") v.autoStartMethod = "login-item";
        // (2) Coerce any other legacy/unknown method (old builds also had a 'none') to 'unset' so a
        //     stale value can't fail the enum and crash boot — same guard style as tunnelProvider.
        if (v.autoStartMethod !== undefined && !["unset", "login-item"].includes(v.autoStartMethod as string)) {
            v.autoStartMethod = "unset";
        }
        // (3) Carry the old boolean forward: `autoStart: true` -> start at login, when the new key
        //     isn't already set, so users who had auto-start on keep it after upgrading.
        if (v.autoStartMethod === undefined && v.autoStart === true) {
            v.autoStartMethod = "login-item";
        }
        return v;
    }
    return input;
}

export function parseConfig(input: unknown): Config {
    return ConfigSchema.parse(coerceLegacy(input));
}

export function parseConfigSafe(input: unknown): z.SafeParseReturnType<unknown, Config> {
    return ConfigSchema.safeParse(coerceLegacy(input));
}

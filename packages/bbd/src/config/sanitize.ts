import { types as utilTypes } from "node:util";
import type { Config } from "./configSchema";

// This deny-list intentionally rejects C0/C1 control bytes at the SMB mount boundary.
// eslint-disable-next-line no-control-regex
const SMB_ADDRESS_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const EXPLICIT_URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;

/**
 * Normalize a configured SMB address only after proving that it cannot carry credentials or
 * URL side data. This intentionally preserves the address forms accepted by SmbMounter today:
 * `smb://host/share`, `//host/share`, Windows `\\host\share`, and bare `host/share` (or a
 * host without a share, which macOS can resolve to a default/user share).
 *
 * Empty/space-only input is the cleared setting. `null` means the value is unsafe or malformed.
 * Callers that merely validate a write should retain the user's non-empty spelling; the returned
 * normalized form is for security decisions and the mount boundary.
 */
export function normalizeCredentialFreeSmbUrl(value: unknown): string | null {
    if (typeof value !== "string" || SMB_ADDRESS_CONTROL_CHARACTERS.test(value)) return null;

    const trimmed = value.trim();
    if (trimmed.length === 0) return "";
    if (trimmed.includes("?") || trimmed.includes("#")) return null;

    const slashes = trimmed.replace(/\\/g, "/");
    const hasExplicitScheme = EXPLICIT_URL_SCHEME.test(slashes);
    if (hasExplicitScheme && !/^smb:\/\//iu.test(slashes)) return null;
    if (slashes.startsWith("/") && !slashes.startsWith("//")) return null;

    const candidate = /^smb:\/\//iu.test(slashes)
        ? slashes
        : slashes.startsWith("//")
          ? `smb:${slashes}`
          : `smb://${slashes}`;
    const authorityStart = candidate.indexOf("//") + 2;
    const authorityEnd = candidate.indexOf("/", authorityStart);
    const rawAuthority = candidate.slice(authorityStart, authorityEnd === -1 ? candidate.length : authorityEnd);
    // WHATWG URL parsing drops an empty `@` marker, so inspect the raw authority as well as the
    // parsed username/password. An `@` in the share path remains a valid ordinary path byte.
    // Percent encoding is useful in a share path, but has no required hostname compatibility use
    // here and can hide authority delimiters from WHATWG's non-special-scheme parser (`%40` is not
    // surfaced as username syntax). Reject encoded authorities rather than guessing how Finder
    // will reinterpret them.
    if (rawAuthority.includes("@") || rawAuthority.includes("%")) return null;

    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        return null;
    }
    if (
        parsed.protocol.toLowerCase() !== "smb:" ||
        parsed.hostname.length === 0 ||
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0
    ) {
        return null;
    }

    const withoutScheme = slashes
        .replace(/^smb:\/\//iu, "")
        .replace(/^\/\//u, "")
        .replace(/\/+$/u, "");
    return `smb://${withoutScheme}`;
}

/**
 * Fields that authenticated config readers may receive. Canonical camelCase names come first;
 * reviewed snake_case aliases follow so an old config.db still drives the current dashboard.
 * Keeping the aliases after their canonical names makes an old persisted value win when the
 * config adapter maps both spellings to the same snake_case wire key. The write adapter
 * retires that alias when a setting is updated, so it cannot later override the new value.
 *
 * Deliberately absent: every credential, plus transient `permissions` /
 * `privateApiRequirements` data (those come from dedicated live-status operations, not config).
 */
const PUBLIC_TOP_LEVEL_KEYS = [
    // Typed config schema (non-secret fields).
    "configSchemaVersion",
    "setupState",
    "socketPort",
    "serverAddress",
    "autoCaffeinate",
    "autoStart",
    "autoStartMethod",
    "enablePrivateApi",
    "enableFtPrivateApi",
    "encryptComs",
    "tunnelProvider",
    "cloudflareDdnsEnabled",
    "cloudflareDdnsRecord",
    "cloudflareDdnsZone",
    "cloudflareDdnsProxied",
    "cloudflareDdnsIntervalSeconds",
    "tlsEnabled",
    "tlsPort",
    "tlsMode",
    "tlsCertPath",
    "tlsKeyPath",
    "tlsDomain",
    "acmeEmail",
    "acmeStaging",
    "rcsEnabled",
    "rcsPingMinutes",
    "rcsReconcileEnabled",
    "rcsDiscoveryMinutes",
    "openFindmyOnStartup",
    "messageBackupEnabled",
    "messageBackupDestinationType",
    "messageBackupFolderPath",
    "messageBackupSmbUrl",
    "messageBackupSmbUsername",
    "messageBackupInterval",
    "messageBackupRetainSnapshots",
    "persistLogs",
    "errorLogIngestionEnabled",

    // Reviewed compatibility fields still consumed by the dashboard / shell. Proxy,
    // start-via-terminal, Hide Dock, start-minimized, and FaceTime calling are typed now, but remain
    // grouped with their aliases while the explicit compatibility projection is supported. Tutorial
    // compatibility is derived from setupState below.
    "proxyService",
    "autoLockMac",
    "startMinimized",
    "startViaTerminal",
    "useCustomCertificate",
    "facetimeCalling",
    "hideDockIcon",

    // Exact legacy aliases that may already be persisted in an older config.db.
    "socket_port",
    "server_address",
    "auto_caffeinate",
    "auto_start",
    "auto_start_method",
    "enable_private_api",
    "enable_ft_private_api",
    "encrypt_coms",
    "tunnel_provider",
    "cloudflare_ddns_enabled",
    "cloudflare_ddns_record",
    "cloudflare_ddns_zone",
    "cloudflare_ddns_proxied",
    "cloudflare_ddns_interval_seconds",
    "tls_enabled",
    "tls_port",
    "tls_mode",
    "tls_cert_path",
    "tls_key_path",
    "tls_domain",
    "acme_email",
    "acme_staging",
    "rcs_enabled",
    "rcs_ping_minutes",
    "rcs_reconcile_enabled",
    "rcs_discovery_minutes",
    "open_findmy_on_startup",
    "message_backup_enabled",
    "message_backup_destination_type",
    "message_backup_folder_path",
    "message_backup_smb_url",
    "message_backup_smb_username",
    "message_backup_interval",
    "message_backup_retain_snapshots",
    "persist_logs",
    "error_log_ingestion_enabled",
    "proxy_service",
    "auto_lock_mac",
    "start_minimized",
    "start_via_terminal",
    "use_custom_certificate",
    "facetime_calling",
    "hide_dock_icon"
] as const satisfies readonly (keyof Config)[];

const CONFIG_NOTIFICATION_CONTAINER_KEYS = ["notifications"] as const satisfies readonly (keyof Config)[];
const NOTIFICATION_CONTAINER_KEYS = ["fcm", "webpush"] as const satisfies readonly (keyof Config["notifications"])[];
const PUBLIC_NOTIFICATION_KEYS = ["defaultProvider"] as const satisfies readonly (keyof Config["notifications"])[];
const PUBLIC_FCM_KEYS = [
    "enabled",
    "oauthClientId"
] as const satisfies readonly (keyof Config["notifications"]["fcm"])[];
const PUBLIC_WEBPUSH_KEYS = [
    "enabled",
    "vapidPublicKey",
    "vapidSubject"
] as const satisfies readonly (keyof Config["notifications"]["webpush"])[];

/** Copy only own fields named by a reviewed schema; malformed/non-object input is rejected. */
function pickOwn(source: unknown, keys: readonly string[]): Record<string, unknown> | null {
    try {
        if (source == null || typeof source !== "object" || Array.isArray(source) || utilTypes.isProxy(source)) {
            return null;
        }
        const prototype: unknown = Reflect.getPrototypeOf(source);
        if (prototype !== Object.prototype && prototype !== null) return null;

        const picked: Record<string, unknown> = {};
        for (const key of keys) {
            const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
            if (!descriptor) continue;
            // Accessors are never part of the public data contract. Reading the descriptor lets
            // us reject one without invoking its getter.
            if (!Object.hasOwn(descriptor, "value")) return null;
            // `undefined` is the in-memory tombstone used while retiring a legacy alias. JSON
            // persistence drops it; omit it here as well so an immediate response behaves exactly
            // like a response after restart.
            if (descriptor.value !== undefined) picked[key] = descriptor.value;
        }
        return picked;
    } catch {
        return null;
    }
}

/**
 * Return the reviewed public projection of config. Unknown top-level and nested fields are
 * excluded regardless of their names; adding a new response field therefore requires an explicit
 * review here. Notification objects are rebuilt from their own nested allowlists.
 */
export function sanitizeConfig(config: Config): Record<string, unknown> {
    const out = pickOwn(config, PUBLIC_TOP_LEVEL_KEYS) ?? {};
    // `password` may be plaintext only while migrating an old database, or a non-secret internal
    // configured marker after the one-way verifier migration. Publish only this boolean.
    out.passwordConfigured = config.password.length > 0;
    const canonicalSmbUrl = normalizeCredentialFreeSmbUrl(out.messageBackupSmbUrl);
    if (canonicalSmbUrl === null || canonicalSmbUrl === "") out.messageBackupSmbUrl = "";

    if (Object.prototype.hasOwnProperty.call(out, "message_backup_smb_url")) {
        const legacySmbUrl = normalizeCredentialFreeSmbUrl(out.message_backup_smb_url);
        if (legacySmbUrl === null) delete out.message_backup_smb_url;
        else if (legacySmbUrl === "") out.message_backup_smb_url = "";
    }
    // Old clients still consume both spellings, but neither persisted alias is authoritative. Emit
    // one consistent compatibility value derived only from the typed current setup state.
    const tutorialIsDone = out.setupState === "complete";
    out.tutorialIsDone = tutorialIsDone;
    out.tutorial_is_done = tutorialIsDone;
    const notificationSource = pickOwn(config, CONFIG_NOTIFICATION_CONTAINER_KEYS)?.notifications;
    const notifications = pickOwn(notificationSource, PUBLIC_NOTIFICATION_KEYS);
    const nested = pickOwn(notificationSource, NOTIFICATION_CONTAINER_KEYS);
    if (notifications && nested) {
        const fcm = pickOwn(nested.fcm, PUBLIC_FCM_KEYS);
        const webpush = pickOwn(nested.webpush, PUBLIC_WEBPUSH_KEYS);
        if (fcm && webpush) {
            notifications.fcm = fcm;
            notifications.webpush = webpush;
            out.notifications = notifications;
        }
    }
    return out;
}

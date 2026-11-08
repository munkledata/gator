/**
 * Browser-safe logical Electron shell channels. Physical IPC names remain private to Electron;
 * these reviewed values describe only the actions exposed through the closed preload bridge.
 */
export const ADMIN_SHELL_CHANNEL_VALUES = Object.freeze([
    "open-log-location",
    "open-app-location",
    "open-fulldisk-preferences",
    "open-accessibility-preferences",
    "open-contacts-preferences",
    "open-automation-preferences",
    "open-notification-preferences",
    "restart-via-terminal",
    "full-restart",
    "reset-app",
    "erase-all-local-data",
    "get-binary-path",
    "open-external",
    "pick-folder"
] as const);

export type AdminShellChannel = (typeof ADMIN_SHELL_CHANNEL_VALUES)[number];

/** Detached HTTP result returned by the privileged Electron preload bridge. */
export interface BridgeHttpResponse {
    status: number;
    body: unknown;
}

/**
 * The daemon routes the dashboard reaches only through Electron main's privileged bridge, which
 * asks for a native confirmation where one applies and adds the per-boot local-admin token. Electron
 * main refuses every other route on that bridge (packages/server/src/rendererBridgePolicy.ts), and
 * the dashboard sends exactly these through it instead of ordinary fetch
 * (packages/ui/src/lib/apiClient.ts). `:id` is one bounded item ID path segment (a webhook or a
 * scheduled message).
 *
 * Every entry is local-admin-only except the two scheduled-message writes. Phones create and change
 * scheduled messages on the daemon directly, with their own credentials, so the daemon cannot
 * reserve those routes for local admin. The dashboard sends them here so that the Mac asks first:
 * the daemon sends a scheduled message later without asking again, and the dashboard's own session
 * may not call them (packages/bbd/src/api/uiSessionAllowlist.ts).
 * packages/bbd/test/adminBridgeRoutes.test.ts checks the list against a real daemon: every entry
 * is local-admin-only apart from those two, and every adminOnly operation is here except one named
 * operator call.
 */
export const ADMIN_BRIDGE_ROUTE_PATTERNS = Object.freeze([
    "GET /api/v1/cache/attachments",
    "POST /api/v1/cache/attachments/clear",
    "POST /api/v1/contact/permission/request",
    "POST /api/v1/devices/test-notification",
    "POST /api/v1/admin/config",
    "POST /api/v1/admin/devices/purge",
    "POST /api/v1/admin/devices/remove",
    "GET /api/v1/admin/device-credentials",
    "GET /api/v1/admin/health",
    "POST /api/v1/admin/device-credentials/issue",
    "POST /api/v1/admin/device-credentials/revoke",
    "POST /api/v1/admin/notifications/webpush/keys",
    "PUT /api/v1/admin/notifications/webpush/subject",
    "POST /api/v1/admin/notifications/webpush/disable",
    "POST /api/v1/admin/notifications/fcm/service-account",
    "DELETE /api/v1/admin/notifications/fcm/service-account",
    "PUT /api/v1/admin/notifications/fcm/oauth-client",
    "POST /api/v1/admin/notifications/fcm/setup",
    "POST /api/v1/admin/network/cloudflare-ddns/sync",
    "POST /api/v1/admin/network/lan/activate",
    "POST /api/v1/admin/network/zrok/start",
    "POST /api/v1/admin/tls/letsencrypt/issue",
    "POST /api/v1/admin/system/auto-start/reconcile",
    "POST /api/v1/admin/system/keep-awake/reconcile",
    "POST /api/v1/admin/findmy/keys/import",
    "DELETE /api/v1/diagnostics/logs",
    "GET /api/v1/message-backup/status",
    "POST /api/v1/message-backup/run",
    "POST /api/v1/message-backup/test-connection",
    "GET /api/v1/rcs/status",
    "GET /api/v1/rcs/pair/status",
    "POST /api/v1/rcs/pair/start",
    "POST /api/v1/rcs/reauth-cookies",
    "POST /api/v1/rcs/unpair",
    "GET /api/v1/webhook",
    "POST /api/v1/webhook",
    "PUT /api/v1/webhook/:id",
    "DELETE /api/v1/webhook/:id",
    "POST /api/v1/scheduled-message",
    "PUT /api/v1/scheduled-message/:id",
    "GET /api/v1/openapi.json"
] as const);

/** Exact log payload shared by the daemon, Electron host, preload, and dashboard. */
export interface RendererLogEntry {
    message: string;
    type: string;
}

/**
 * Exact macOS Keychain namespace owned by Gator. Keep this browser-safe ownership declaration
 * shared with the Electron privacy-erase boundary so deletion can never widen to another app's
 * service.
 */
export const GATOR_KEYCHAIN_SERVICE = "com.gator.server" as const;

/**
 * Read only to recover Gator's data key if its own item is missing or wrong (see
 * VaultedConfigStore #loadOrCreateDataKey). Gator never writes to or deletes from this service.
 */
export const GATOR_LEGACY_KEYCHAIN_READ_ONLY_SERVICE = "bluebubbles-server" as const;

export const GATOR_KEYCHAIN_PROBE_ACCOUNT = "__bbd_probe__" as const;
export const GATOR_KEYCHAIN_DATA_KEY_ACCOUNT = "__bbd_secrets_data_key__" as const;

/**
 * Account names that a privacy erase deletes from Gator's own service as a precaution. Gator never
 * wrote them there: the old one-item-per-credential layout only ever lived in the pre-namespace
 * service.
 */
export const GATOR_KEYCHAIN_LEGACY_SECRET_ACCOUNT_VALUES = Object.freeze([
    "password",
    "notifications.fcm.serviceAccount",
    "notifications.fcm.oauthClientSecret",
    "notifications.webpush.vapidPrivateKey",
    "cloudflareDdnsApiToken",
    "messageBackupSmbPassword",
    "zrokToken",
    "zrok_token"
] as const);

/** Closed deletion allowlist for a Gator privacy erase; the legacy service is intentionally absent. */
export const GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES = Object.freeze([
    GATOR_KEYCHAIN_PROBE_ACCOUNT,
    GATOR_KEYCHAIN_DATA_KEY_ACCOUNT,
    ...GATOR_KEYCHAIN_LEGACY_SECRET_ACCOUNT_VALUES
] as const);

export const ADMIN_SHELL_VOID_RESULT_CHANNEL_VALUES = Object.freeze([
    "open-app-location",
    "open-fulldisk-preferences",
    "open-accessibility-preferences",
    "open-contacts-preferences",
    "open-automation-preferences",
    "open-notification-preferences",
    "restart-via-terminal",
    "full-restart"
] as const satisfies readonly AdminShellChannel[]);

export type AdminShellVoidResultChannel =
    (typeof ADMIN_SHELL_VOID_RESULT_CHANNEL_VALUES)[number];

export type AdminShellResetAppResult = Readonly<{ success: true }>;
export type AdminShellEraseLocalDataResult = Readonly<{ success: true }>;
export type AdminShellOpenExternalResult =
    | Readonly<{ success: true }>
    | Readonly<{ success: false; message: string }>;
export type AdminShellPickedFolderResult = Readonly<{ path: string | null }>;

/** Exact physical preload results before the UI applies channel-specific validation/projection. */
export interface AdminShellResultByChannel {
    "open-log-location": "";
    "open-app-location": void;
    "open-fulldisk-preferences": void;
    "open-accessibility-preferences": void;
    "open-contacts-preferences": void;
    "open-automation-preferences": void;
    "open-notification-preferences": void;
    "restart-via-terminal": void;
    "full-restart": void;
    "reset-app": AdminShellResetAppResult;
    "erase-all-local-data": AdminShellEraseLocalDataResult;
    "get-binary-path": string;
    "open-external": AdminShellOpenExternalResult;
    "pick-folder": AdminShellPickedFolderResult;
}

/** `open-external` is the only logical shell action with a payload. */
export interface AdminShellInputByChannel {
    "open-log-location": undefined;
    "open-app-location": undefined;
    "open-fulldisk-preferences": undefined;
    "open-accessibility-preferences": undefined;
    "open-contacts-preferences": undefined;
    "open-automation-preferences": undefined;
    "open-notification-preferences": undefined;
    "restart-via-terminal": undefined;
    "full-restart": undefined;
    "reset-app": undefined;
    "erase-all-local-data": undefined;
    "get-binary-path": undefined;
    "open-external": string;
    "pick-folder": undefined;
}

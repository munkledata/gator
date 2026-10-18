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
    "hot-restart",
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
 * Pre-namespace compatibility input used only while upgrading an established Gator config DB.
 * Gator must never write to or delete from this service: stock BlueBubbles may coexist and own it.
 */
export const GATOR_LEGACY_KEYCHAIN_READ_ONLY_SERVICE = "bluebubbles-server" as const;

export const GATOR_KEYCHAIN_PROBE_ACCOUNT = "__bbd_probe__" as const;
export const GATOR_KEYCHAIN_DATA_KEY_ACCOUNT = "__bbd_secrets_data_key__" as const;

/**
 * Account names of the retired one-item-per-credential Keychain layout. Gator only ever wrote that
 * layout in the pre-namespace service, never in its own. The privacy erase still lists these names
 * for Gator's own service.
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
    "hot-restart",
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
    "hot-restart": void;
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
    "hot-restart": undefined;
    "full-restart": undefined;
    "reset-app": undefined;
    "erase-all-local-data": undefined;
    "get-binary-path": undefined;
    "open-external": string;
    "pick-folder": undefined;
}

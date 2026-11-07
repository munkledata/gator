/**
 * Browser-safe routing metadata shared by the strict server contracts and the small dashboard
 * client. Keep Zod schemas out of this module so importing routes cannot pull Zod into the browser
 * bundle.
 */
export const RCS_REAUTH_COOKIES_MAX_LENGTH = 128 * 1024;
export const RCS_REAUTH_MESSAGE_MAX_LENGTH = 512;
export const RCS_PAIRING_FAILURE_MESSAGE =
    "RCS pairing could not complete. Verify the copied Google session and try again.";
export const RCS_STATUS_LAUNCH_FAILED_MESSAGE = "The RCS bridge could not remain running.";
export const RCS_STATUS_UNREACHABLE_MESSAGE = "The RCS bridge is temporarily unavailable.";
export const RCS_SIDECAR_STATES = [
    "idle",
    "awaiting_cookies",
    "pairing",
    "awaiting_emoji",
    "paired",
    "failed"
] as const;
/** The fixed result words of the daemon's Firefox cookie refresh. The RCS status reports the timer's last one. */
export const RCS_REFRESH_RESULTS = [
    "applied",
    "staged",
    "disabled",
    "unpaired",
    "missing-cookies",
    "unavailable"
] as const;

/** Browser-safe equivalent of the short single/composite emoji shown during RCS pairing. */
export function isRcsPairingEmoji(value: unknown): value is string {
    return typeof value === "string" &&
        value.length <= 32 &&
        new TextEncoder().encode(value).byteLength <= 64 &&
        /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F)?(?:\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F)?(?:\p{Emoji_Modifier})?)*)$/u.test(value);
}

/** Browser-safe guard for the bounded opaque phone identifier returned by the RCS sidecar. */
export function isBoundedRcsPhoneId(value: unknown): value is string {
    return typeof value === "string" &&
        value.length <= 256 &&
        (value === "" || /^[\p{L}\p{N}+][\p{L}\p{N}._@:+-]*$/u.test(value));
}

const RCS_PROVIDER_EPOCH_BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Browser-safe check for an RCS provider epoch: "gpe1_" plus an unpadded base64url SHA-256 digest. */
export function isCanonicalRcsProviderEpoch(value: unknown): value is string {
    if (typeof value !== "string" || !/^gpe1_[A-Za-z0-9_-]{43}$/u.test(value)) return false;
    // A 32-byte SHA-256 digest has 43 unpadded base64url characters. Its final character
    // carries four data bits followed by two zero padding bits, so only canonical encodings
    // have the low two alphabet-index bits clear.
    return (RCS_PROVIDER_EPOCH_BASE64URL.indexOf(value.at(-1)!) & 0b11) === 0;
}

/** Browser-safe equivalent of the status schema's bounded offset-aware timestamp. */
export function isRcsLastPhoneResponse(value: unknown): value is string {
    return value === "" || (
        typeof value === "string" &&
        value.length <= 64 &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(value.slice(0, 10))
    );
}

/** Browser-safe identifier for one webhook item path; excludes URL dot-segment aliases. */
export function isWebhookDeletionId(value: unknown): value is string {
    return typeof value === "string" &&
        value.length >= 1 &&
        value.length <= 256 &&
        value !== "." &&
        value !== ".." &&
        /^[A-Za-z0-9._~-]+$/.test(value);
}

/**
 * True only for non-empty canonical RFC 4648 base64 with required padding and zero pad bits.
 * This intentionally avoids runtime-specific decoders so the same check is safe in browsers and Node.
 */
export function isCanonicalBase64(value: unknown): value is string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length % 4 !== 0 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    ) {
        return false;
    }

    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (value.endsWith("==")) return alphabet.indexOf(value[value.length - 3]!) % 16 === 0;
    if (value.endsWith("=")) return alphabet.indexOf(value[value.length - 2]!) % 4 === 0;
    return true;
}

/** Browser/server limits for local-admin Message Backup control responses. */
export const MESSAGE_BACKUP_ID_MAX_LENGTH = 256;
export const MESSAGE_BACKUP_STRING_MAX_LENGTH = 4_096;
export const MESSAGE_BACKUP_STATUS_RUNS_MAX_LENGTH = 10;
export const MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX = 8_640_000_000_000_000;

/** Browser/server limits for the authenticated live runtime-identity response. */
export const RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH = 255;
export const RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH = 512;

/** Browser-safe keep-awake states shared by the daemon contract and dashboard client. */
export const KEEP_AWAKE_RUNTIME_STATES = [
    "service_stopped",
    "disabled",
    "starting",
    "running",
    "restart_pending",
    "stopping",
    "termination_unconfirmed",
    "failed"
] as const;

/** Browser-safe Auto Start latest-attempt states shared by the daemon contract and dashboard client. */
export const AUTO_START_RUNTIME_STATES = [
    "not_reconciled",
    "reconciling",
    "enabled_next_login",
    "disabled_next_login",
    "program_unavailable",
    "failed",
    "outcome_unconfirmed"
] as const;

type RouteMethod = "GET" | "POST" | "PUT" | "DELETE";
const routesFor = <const Method extends RouteMethod>(method: Method) =>
    <const Name extends string, const Path extends string>(name: Name, path: Path) =>
        ({ name, method, path } as const);
const get = routesFor("GET");
const post = routesFor("POST");
const put = routesFor("PUT");
const del = routesFor("DELETE");

const dashboardEvent = <const Name extends string>(name: Name) => Object.freeze({ name });

/** Browser-safe event names shared by the daemon, Electron log bridge, and dashboard. */
export const AdminDashboardEvents = Object.freeze({
    newLog: dashboardEvent("new-log"),
    configUpdate: dashboardEvent("config-update"),
    configSnapshot: dashboardEvent("config-snapshot"),
    newAlert: dashboardEvent("new-alert"),
    refreshAlerts: dashboardEvent("refresh-alerts"),
    scheduledMessageUpdate: Object.freeze({
        name: "scheduled-message-update",
        payload: null
    } as const),
    messageBackupStatus: dashboardEvent("message-backup-status"),
    firebaseSetupStatus: dashboardEvent("firebase-setup-status")
});

export type AdminDashboardEventName =
    (typeof AdminDashboardEvents)[keyof typeof AdminDashboardEvents]["name"];

export const AdminDashboardRoutes = {
    getConfig: get("get-config", "/api/v1/config"),
    getConfigSnapshot: get("get-config-snapshot", "/api/v1/config/snapshot"),
    updateConfig: post("admin-update-config", "/api/v1/admin/config"),
    getAdminHealth: get("admin-health", "/api/v1/admin/health"),
    getEnvironment: get("admin-get-environment", "/api/v1/server/environment"),
    getCapabilityMatrix: get("admin-get-capability-matrix", "/api/v1/server/capabilities"),
    getRuntimeIdentity: get("admin-get-runtime-identity", "/api/v1/system/identity"),
    getAutoStartStatus: get("admin-get-auto-start-status", "/api/v1/system/auto-start/status"),
    reconcileAutoStart: post("admin-reconcile-auto-start", "/api/v1/admin/system/auto-start/reconcile"),
    getKeepAwakeStatus: get("admin-get-keep-awake-status", "/api/v1/system/keep-awake/status"),
    reconcileKeepAwake: post("admin-reconcile-keep-awake", "/api/v1/admin/system/keep-awake/reconcile"),
    getFcmStatus: get("admin-get-fcm-status", "/api/v1/notifications/fcm/status"),
    getWebPushStatus: get("admin-get-vapid-status", "/api/v1/notifications/webpush/status"),
    getAttachmentCacheInfo: get("attachment-cache-info", "/api/v1/cache/attachments"),
    clearAttachmentCache: post("attachment-cache-clear", "/api/v1/cache/attachments/clear"),
    listDevices: get("list-devices", "/api/v1/devices"),
    sendTestNotification: post("admin-send-test-notification", "/api/v1/devices/test-notification"),
    removeDevice: post("admin-remove-device", "/api/v1/admin/devices/remove"),
    purgeDevices: post("purge-devices", "/api/v1/admin/devices/purge"),
    listDeviceCredentials: get("admin-list-device-credentials", "/api/v1/admin/device-credentials"),
    issueDeviceCredential: post("admin-issue-device-credential", "/api/v1/admin/device-credentials/issue"),
    revokeDeviceCredential: post("admin-revoke-device-credential", "/api/v1/admin/device-credentials/revoke"),
    generateVapidKeys: post("admin-generate-vapid-keys", "/api/v1/admin/notifications/webpush/keys"),
    setWebPushSubject: put("admin-set-webpush-subject", "/api/v1/admin/notifications/webpush/subject"),
    disableWebPush: post("admin-disable-webpush", "/api/v1/admin/notifications/webpush/disable"),
    setFcmServiceAccount: post("admin-set-fcm-service-account", "/api/v1/admin/notifications/fcm/service-account"),
    clearFcmServiceAccount: del("admin-clear-fcm-service-account", "/api/v1/admin/notifications/fcm/service-account"),
    setFcmOAuthClient: put("admin-set-fcm-oauth-client", "/api/v1/admin/notifications/fcm/oauth-client"),
    startFirebaseSetup: post("admin-start-firebase-setup", "/api/v1/admin/notifications/fcm/setup"),
    getFirebaseSetupStatus: get("admin-get-firebase-setup-status", "/api/v1/admin/notifications/fcm/setup/status"),
    getPublicIp: get("admin-get-public-ip", "/api/v1/admin/network/public-ip"),
    syncCloudflareDdns: post("admin-sync-cloudflare-ddns", "/api/v1/admin/network/cloudflare-ddns/sync"),
    activateLan: post("admin-activate-lan", "/api/v1/admin/network/lan/activate"),
    startZrok: post("admin-start-zrok", "/api/v1/admin/network/zrok/start"),
    listContacts: get("get-contacts", "/api/v1/contact"),
    queryContacts: post("query-contacts", "/api/v1/contact/query"),
    contactPermissionStatus: get("contact-permission-status", "/api/v1/contact/permission"),
    requestContactPermission: post("request-contact-permission", "/api/v1/contact/permission/request"),
    getPermissions: get("admin-get-permissions", "/api/v1/system/permissions"),
    getPrivateApiRequirements: get("admin-get-private-api-requirements", "/api/v1/private-api/requirements"),
    getPrivateApiStatus: get("admin-get-private-api-status", "/api/v1/private-api/status"),
    getTlsStatus: get("admin-get-tls-status", "/api/v1/tls/status"),
    issueLetsEncrypt: post("admin-issue-letsencrypt", "/api/v1/admin/tls/letsencrypt/issue"),
    getFindMyKeyStatus: get("admin-get-findmy-key-status", "/api/v1/admin/findmy/keys/status"),
    importFindMyKeys: post("admin-import-findmy-keys", "/api/v1/admin/findmy/keys/import"),
    getRcsStatus: get("rcs-status", "/api/v1/rcs/status"),
    getRcsPairStatus: get("rcs-pair-status", "/api/v1/rcs/pair/status"),
    startRcsPairing: post("rcs-pair-start", "/api/v1/rcs/pair/start"),
    unpairRcs: post("rcs-unpair", "/api/v1/rcs/unpair"),
    reauthRcsCookies: post("rcs-reauth-cookies", "/api/v1/rcs/reauth-cookies"),
    runMessageBackupNow: post("message-backup-run-now", "/api/v1/message-backup/run"),
    getMessageBackupStatus: get("message-backup-status", "/api/v1/message-backup/status"),
    testMessageBackupConnection: post("message-backup-test-connection", "/api/v1/message-backup/test-connection"),
    listWebhooks: get("list-webhooks", "/api/v1/webhook"),
    createWebhook: post("create-webhook", "/api/v1/webhook"),
    updateWebhook: put("update-webhook", "/api/v1/webhook/:id"),
    deleteWebhook: del("delete-webhook", "/api/v1/webhook/:id"),
    queryChats: post("get-chats", "/api/v1/chat/query"),
    listScheduledMessages: get("list-scheduled-messages", "/api/v1/scheduled-message"),
    createScheduledMessage: post("create-scheduled-message", "/api/v1/scheduled-message"),
    updateScheduledMessage: put("update-scheduled-message", "/api/v1/scheduled-message/:id"),
    deleteScheduledMessage: del("delete-scheduled-message", "/api/v1/scheduled-message/:id"),
    deleteAllScheduledMessages: del("delete-scheduled-messages", "/api/v1/scheduled-message"),
    getStatisticsSnapshot: post("get-statistics-snapshot", "/api/v1/statistics/snapshot"),
    listAlerts: get("get-alerts", "/api/v1/alerts"),
    clearAlerts: del("clear-alerts", "/api/v1/alerts"),
    markAlertsAsRead: post("mark-alerts-as-read", "/api/v1/alerts/read"),
    clearLogs: del("diagnostics-clear-logs", "/api/v1/diagnostics/logs")
} as const;

/** True only for a canonical dotted-decimal address in one of the three RFC1918 LAN ranges. */
export function isCanonicalRfc1918Ipv4(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const parts = value.split(".");
    if (parts.length !== 4) return false;
    const octets: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false;
        const octet = Number(part);
        if (octet > 255) return false;
        octets.push(octet);
    }
    return octets[0] === 10 ||
        (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
        (octets[0] === 192 && octets[1] === 168);
}

/** Browser-safe guard for the exact credential-free LAN URL returned by LAN activation. */
export function isCanonicalLanServerAddress(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const match = /^http:\/\/([^:/]+):([1-9][0-9]{0,4})$/.exec(value);
    if (!match || !isCanonicalRfc1918Ipv4(match[1])) return false;
    const port = Number(match[2]);
    return Number.isSafeInteger(port) && port >= 1 && port <= 65_535;
}

/** True only for a bounded HTTPS URL that cannot embed user-info credentials. */
export function isCredentialFreeHttpsUrl(value: unknown): value is string {
    if (typeof value !== "string" || value.length < 1 || value.length > 2_048 || value.trim() !== value) {
        return false;
    }
    try {
        const url = new URL(value);
        return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname !== "";
    } catch {
        return false;
    }
}

function parsePublicHttpsIpv4(address: string): number | null {
    const parts = address.split(".");
    if (parts.length !== 4) return null;
    let numeric = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
        const octet = Number(part);
        if (octet > 255) return null;
        numeric = numeric * 256 + octet;
    }
    return numeric >>> 0;
}

function parsePublicHttpsIpv6(address: string): bigint | null {
    let source = address.toLowerCase();
    if (source.includes("%")) return null;
    if (source.includes(".")) {
        const lastColon = source.lastIndexOf(":");
        const ipv4 = parsePublicHttpsIpv4(source.slice(lastColon + 1));
        if (lastColon < 0 || ipv4 === null) return null;
        source = `${source.slice(0, lastColon)}:${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
    }
    const halves = source.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
    const words = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
    if (words.length !== 8 || words.some(word => !/^[0-9a-f]{1,4}$/.test(word))) return null;
    let numeric = BigInt(0);
    for (const word of words) numeric = (numeric << BigInt(16)) | BigInt(Number.parseInt(word, 16));
    return numeric;
}

function publicHttpsIpv6InCidr(value: bigint, network: bigint, prefix: number): boolean {
    const shift = BigInt(128 - prefix);
    return (value >> shift) === (network >> shift);
}

const PUBLIC_HTTPS_IPV6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
    ["0x00000000000000000000000000000000", 96],
    ["0x00000000000000000000ffff00000000", 96],
    ["0x0064ff9b000000000000000000000000", 96],
    ["0x0064ff9b000100000000000000000000", 48],
    ["0x01000000000000000000000000000000", 64],
    ["0x20010000000000000000000000000000", 23],
    ["0x20010db8000000000000000000000000", 32],
    ["0x20020000000000000000000000000000", 16],
    ["0x2620004f800000000000000000000000", 48],
    ["0x3ffe0000000000000000000000000000", 16],
    ["0x3fff0000000000000000000000000000", 20],
    ["0x5f000000000000000000000000000000", 16],
    ["0xfc000000000000000000000000000000", 7],
    ["0xfe800000000000000000000000000000", 10],
    ["0xfec00000000000000000000000000000", 10],
    ["0xff000000000000000000000000000000", 8]
];

/**
 * Browser-safe registration guard for sensitive outbound endpoints. It deliberately owns no
 * length policy and returns only a boolean; callers retain the original string byte-for-byte.
 */
export function isPublicHttpsUrl(value: unknown): value is string {
    if (typeof value !== "string") return false;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password) return false;
        const serializedHostname = url.hostname;
        const ipv6Literal = serializedHostname.startsWith("[") && serializedHostname.endsWith("]");
        const hostname = serializedHostname
            .replace(/^\[|\]$/g, "")
            .replace(/\.+$/g, "")
            .toLowerCase();
        if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
            return false;
        }
        if (ipv6Literal) {
            const ipv6 = parsePublicHttpsIpv6(hostname);
            return ipv6 !== null &&
                publicHttpsIpv6InCidr(ipv6, BigInt("0x20000000000000000000000000000000"), 3) &&
                !PUBLIC_HTTPS_IPV6_BLOCKED.some(([network, prefix]) =>
                    publicHttpsIpv6InCidr(ipv6, BigInt(network), prefix)
                );
        }
        return parsePublicHttpsIpv4(hostname) === null || isCanonicalGloballyPublicIpv4(hostname);
    } catch {
        return false;
    }
}

export const WEBPUSH_SUBJECT_VALIDATION_MESSAGE =
    "Web Push subject must be a valid mailto: or https: contact URI";

export const FIREBASE_SETUP_MISSING_CLIENT_MESSAGE =
    "Add your Google OAuth client ID before starting automatic setup.";
export const FIREBASE_SETUP_START_FAILED_MESSAGE =
    "Automatic Firebase setup could not be started. Try again.";
export const FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE =
    "Firebase setup could not complete. Check the local logs and try again.";
export const FIREBASE_SETUP_ERROR_MESSAGES = [
    "Google sign-in was cancelled or denied.",
    "Firebase setup expired — restart setup",
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    "Authorization was denied or returned no code"
] as const;

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x00000000, 8],
    [0x0a000000, 8],
    [0x64400000, 10],
    [0x7f000000, 8],
    [0xa9fe0000, 16],
    [0xac100000, 12],
    [0xc0000000, 24],
    [0xc0000200, 24],
    [0xc01fc400, 24],
    [0xc034c100, 24],
    [0xc0586300, 24],
    [0xc0a80000, 16],
    [0xc0af3000, 24],
    [0xc6120000, 15],
    [0xc6336400, 24],
    [0xcb007100, 24],
    [0xe0000000, 3]
];

/** Browser-safe canonical IPv4 policy used by both Cloudflare response boundaries. */
export function isCanonicalGloballyPublicIpv4(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const parts = value.split(".");
    if (parts.length !== 4) return false;
    let numeric = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false;
        const octet = Number(part);
        if (octet > 255) return false;
        numeric = numeric * 256 + octet;
    }
    const address = numeric >>> 0;
    return !BLOCKED_IPV4_RANGES.some(([network, prefix]) => {
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
        return ((address & mask) >>> 0) === ((network & mask) >>> 0);
    });
}

export function isGoogleFirebaseConsentUrl(value: string): boolean {
    try {
        const url = new URL(value);
        if (
            url.protocol !== "https:" ||
            url.hostname !== "accounts.google.com" ||
            url.port !== "" ||
            url.username !== "" ||
            url.password !== "" ||
            url.hash !== "" ||
            url.pathname !== "/o/oauth2/v2/auth"
        ) {
            return false;
        }
        const required = {
            response_type: "code",
            client_id: "",
            redirect_uri: "",
            scope: "",
            state: "",
            code_challenge: "",
            code_challenge_method: "S256",
            access_type: "offline",
            prompt: "consent"
        } as const;
        return url.searchParams.size === 9 && Object.entries(required).every(([key, exact]) => {
            const candidates = url.searchParams.getAll(key);
            return candidates.length === 1 && candidates[0] !== "" && (!exact || candidates[0] === exact);
        });
    } catch {
        return false;
    }
}

const MAX_WEBPUSH_SUBJECT_BYTES = 256;
// `[` is already literal inside this character class; `\]` and `\-` keep those
// two allowed characters from acting as class delimiters or a range operator.
const ASCII_URI_WITHOUT_FRAGMENT = /^[A-Za-z0-9\-._~:/?[\]@!$&'()*+,;=%]+$/;
const MALFORMED_PERCENT_ESCAPE = /%(?![0-9a-fA-F]{2})/;
const VAPID_MAILBOX_URI_LOCAL =
    /^(?:[A-Za-z0-9!$'*+_~-]|%[0-9a-fA-F]{2})+(?:\.(?:[A-Za-z0-9!$'*+_~-]|%[0-9a-fA-F]{2})+)*$/;
const VAPID_MAILBOX_LOCAL =
    /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const VAPID_MAILBOX_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const utf8Length = (value: string): number => new TextEncoder().encode(value).byteLength;

/** Browser-safe policy for the native folder path accepted by the Find My key importer. */
export function isBoundedAbsoluteFindMyImportPath(value: unknown): value is string {
    return typeof value === "string" &&
        value.startsWith("/") &&
        !value.includes("\0") &&
        utf8Length(value) <= 4_096;
}

function invalidWebPushSubject(): never {
    throw new Error(WEBPUSH_SUBJECT_VALIDATION_MESSAGE);
}

/**
 * Normalize the one Web Push contact-subject policy at every boundary. Only ordinary ASCII spaces
 * are trimmed: broader Unicode trimming could hide an invisible character before validation.
 */
export function normalizeWebPushSubject(
    value: unknown,
    options: { allowAbsent?: boolean } = {}
): string | undefined {
    if (value === undefined || value === null) {
        if (options.allowAbsent === true) return undefined;
        return invalidWebPushSubject();
    }
    if (typeof value !== "string") return invalidWebPushSubject();
    const subject = value.replace(/^ +/, "").replace(/ +$/, "");
    if (
        !subject ||
        utf8Length(subject) > MAX_WEBPUSH_SUBJECT_BYTES ||
        !ASCII_URI_WITHOUT_FRAGMENT.test(subject) ||
        MALFORMED_PERCENT_ESCAPE.test(subject)
    ) {
        return invalidWebPushSubject();
    }

    if (subject.startsWith("mailto:")) {
        const address = subject.slice("mailto:".length);
        const at = address.indexOf("@");
        const local = address.slice(0, at);
        const domain = address.slice(at + 1);
        let decodedLocal: string;
        try {
            decodedLocal = decodeURIComponent(local);
        } catch {
            return invalidWebPushSubject();
        }
        if (
            at > 0 &&
            at === address.lastIndexOf("@") &&
            VAPID_MAILBOX_URI_LOCAL.test(local) &&
            utf8Length(decodedLocal) <= 64 &&
            VAPID_MAILBOX_LOCAL.test(decodedLocal) &&
            domain.length <= 253 &&
            domain.split(".").every(label => VAPID_MAILBOX_DOMAIN_LABEL.test(label))
        ) {
            return subject;
        }
        return invalidWebPushSubject();
    }

    if (!subject.startsWith("https://") || subject.includes("[") || subject.includes("]")) {
        return invalidWebPushSubject();
    }
    try {
        const parsed = new URL(subject);
        if (
            parsed.protocol === "https:" &&
            parsed.hostname &&
            parsed.hostname.split(".").every(label => VAPID_MAILBOX_DOMAIN_LABEL.test(label)) &&
            !parsed.username &&
            !parsed.password &&
            !parsed.hash
        ) {
            return subject;
        }
    } catch {
        // Fall through to the fixed validation error.
    }
    return invalidWebPushSubject();
}

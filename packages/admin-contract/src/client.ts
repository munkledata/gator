import { CONFIG_READ_FIELDS } from "./configFields";
import type {
    ActivateLanResult,
    AdminAlert,
    AdminHealthResult,
    AdminRemoveDeviceInput,
    AdminRemoveDeviceResult,
    AttachmentCacheClearResult,
    AttachmentCacheInfo,
    AutoStartRuntimeStatus,
    ClearAlertsResult,
    ClearLogsResult,
    CloudflareDdnsSyncResult,
    ConfigAuthority,
    ConfigPatch,
    ConfigSnapshotResult,
    Contact,
    ContactPermissionResult,
    ContactsResult,
    CreateScheduledMessageInput,
    CreateWebhookInput,
    DeleteAllScheduledMessagesResult,
    DeleteScheduledMessageInput,
    DeleteScheduledMessageResult,
    DeleteWebhookInput,
    DeleteWebhookResult,
    DeviceCredentialSummary,
    DeviceSummary,
    EnvironmentInfo,
    FirebaseSetupState,
    FcmMutationResult,
    FcmStatus,
    FindMyKeysStatus,
    ImportFindMyKeysInput,
    ImportFindMyKeysResult,
    IssueDeviceCredentialInput,
    IssueDeviceCredentialResult,
    IssueLetsEncryptInput,
    IssueLetsEncryptResult,
    KeepAwakeRuntimeStatus,
    GenerateVapidKeysInput,
    GenerateVapidKeysResult,
    ListAlertsResult,
    ListDevicesResult,
    ListDeviceCredentialsResult,
    ListScheduledMessagesResult,
    ListWebhooksResult,
    MarkAlertsReadInput,
    MarkAlertsReadResult,
    MessageBackupRun,
    MessageBackupStatusResult,
    PermissionsResult,
    PrivateApiRequirementsResult,
    PrivateApiStatus,
    PublicIpResult,
    PurgeDevicesResult,
    QueryContactsInput,
    RcsPairStartInput,
    RcsPairStartResult,
    RcsPairStatusResult,
    RcsUnpairResult,
    RcsStatusResult,
    RcsReauthCookiesInput,
    RcsReauthCookiesResult,
    ReinjectHelperResult,
    RevokeDeviceCredentialInput,
    RevokeDeviceCredentialResult,
    RuntimeIdentityResult,
    RunMessageBackupNowResult,
    ScheduledMessageResult,
    SanitizedConfigResult,
    SchedulingChatsResult,
    SendTestNotificationResult,
    SetFcmOAuthClientInput,
    SetFcmOAuthClientResult,
    SetFcmServiceAccountInput,
    SetFcmServiceAccountResult,
    SetWebPushSubjectInput,
    StartFirebaseSetupResult,
    StatisticsSnapshotInput,
    StatisticsSnapshotResult,
    TestMessageBackupConnectionResult,
    TlsRuntimeStatus,
    UpdateScheduledMessageInput,
    UpdateWebhookInput,
    WebhookResult,
    WebPushMutationResult,
    WebPushStatus,
    ZrokStartResult
} from "./contracts";
import {
    DEVICE_CREDENTIAL_SCOPE_VALUES,
    isDeviceCredentialToken,
    isDeviceCredentialScope,
    type DeviceCredentialScope
} from "./deviceCredentials";
import { hasOnlyAcceptedConfigPatchKeys } from "./configPatchKeys";
import {
    ADMIN_CAPABILITY_DEFINITIONS,
    ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES,
    ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES,
    isAllowedDynamicUnavailableReasonForCapability,
    liveValidationForCapabilityStatus,
    requiredRuntimeUnavailableReasonForCapability,
    staticUnavailableReasonForCapability,
    type AdminCapabilityMatrixResult,
    type AdminCapabilityRuntime,
    type AdminCapabilityUnavailableReason
} from "./capabilities";
import type { RendererLogEntry } from "./shell";
import {
    AdminDashboardRoutes,
    AUTO_START_RUNTIME_STATES,
    FIREBASE_SETUP_MISSING_CLIENT_MESSAGE,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    FIREBASE_SETUP_START_FAILED_MESSAGE,
    isCanonicalBase64,
    isCanonicalGloballyPublicIpv4,
    isCanonicalLanServerAddress,
    isCanonicalRcsProviderEpoch,
    isBoundedAbsoluteFindMyImportPath,
    isCredentialFreeHttpsUrl,
    isGoogleFirebaseConsentUrl,
    isBoundedRcsPhoneId,
    isRcsPairingEmoji,
    isRcsLastPhoneResponse,
    isPublicHttpsUrl,
    isWebhookDeletionId,
    KEEP_AWAKE_RUNTIME_STATES,
    MESSAGE_BACKUP_ID_MAX_LENGTH,
    MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX,
    MESSAGE_BACKUP_STATUS_RUNS_MAX_LENGTH,
    MESSAGE_BACKUP_STRING_MAX_LENGTH,
    normalizeWebPushSubject,
    RCS_REAUTH_COOKIES_MAX_LENGTH,
    RCS_REAUTH_MESSAGE_MAX_LENGTH,
    RCS_PAIRING_FAILURE_MESSAGE,
    RCS_SIDECAR_STATES,
    RCS_STATUS_LAUNCH_FAILED_MESSAGE,
    RCS_STATUS_UNREACHABLE_MESSAGE,
    RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH,
    RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH
} from "./routes";

export type AdminContractMethod = "GET" | "POST" | "PUT" | "DELETE";

export type AdminContractTransport = (method: AdminContractMethod, path: string, body?: unknown) => Promise<unknown>;

/** Safe, stable UI error for a request or response that disagrees with the shared contract. */
export class AdminContractViolationError extends Error {
    readonly code = "admin_contract_violation";

    constructor(readonly operation: string) {
        super(`The server returned an invalid response for ${operation}`);
        this.name = "AdminContractViolationError";
    }
}

const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isNumber = (value: unknown): value is number => typeof value === "number";

type RuntimeGuard<T> = (value: unknown) => value is T;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/** Return Zod-equivalent safe arrays: require dense slots and reject fields Zod would strip. */
function isDenseArray<T>(value: unknown, itemGuard: RuntimeGuard<T>): value is T[] {
    if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false;
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index) || !itemGuard(value[index])) return false;
    }
    return true;
}

function hasExactOwnKeys(
    value: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[] = []
): boolean {
    const allowed = new Set([...required, ...optional]);
    return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => allowed.has(key));
}

type UnknownGuard = (value: unknown) => boolean;

const RETIRED_CONFIG_KEYS = [
    "computerId",
    "computer_id",
    "detectedImessage",
    "detected_imessage",
    "zrokReserveTunnel",
    "zrok_reserve_tunnel",
    "zrokReservedName",
    "zrok_reserved_name",
    "zrokToken",
    "zrok_token"
] as const;
type RetiredConfigKey = (typeof RETIRED_CONFIG_KEYS)[number];

const RETIRED_CONFIG_RESULT_TYPES: Readonly<Record<RetiredConfigKey, "boolean" | "string">> = {
    computerId: "string",
    computer_id: "string",
    detectedImessage: "string",
    detected_imessage: "string",
    zrokReserveTunnel: "boolean",
    zrok_reserve_tunnel: "boolean",
    zrokReservedName: "string",
    zrok_reserved_name: "string",
    zrokToken: "string",
    zrok_token: "string"
};

const OPTIONAL_CANONICAL_CONFIG_KEYS: ReadonlySet<string> = new Set([
    "proxyService",
    "autoLockMac",
    "startMinimized",
    "startViaTerminal",
    "useCustomCertificate",
    "facetimeCalling",
    "hideDockIcon"
]);
const REQUIRED_CONFIG_RESULT_GUARDS: Readonly<Record<string, UnknownGuard>> = {
    ...Object.fromEntries(
        Object.entries(CONFIG_READ_FIELDS)
            .filter(([key]) => !OPTIONAL_CANONICAL_CONFIG_KEYS.has(key))
            .map(([key, field]) => [key, field.guard])
    ),
    tutorial_is_done: CONFIG_READ_FIELDS.tutorialIsDone.guard
};
const OPTIONAL_CONFIG_RESULT_GUARDS: Readonly<Record<string, UnknownGuard>> = {
    ...Object.fromEntries(
        Object.entries(CONFIG_READ_FIELDS).flatMap(([key, { alias, guard }]) => [
            ...(OPTIONAL_CANONICAL_CONFIG_KEYS.has(key) ? [[key, guard]] : []),
            ...(["configSchemaVersion", "setupState", "passwordConfigured", "tutorialIsDone", "notifications"].includes(
                key
            )
                ? []
                : [[alias, guard]])
        ])
    ),
    // These historical wire values are normalized only by the dashboard's legacy adapter.
    auto_start_method: value => isString(value) && ["unset", "login-item", "none", "launch-agent"].includes(value),
    tunnel_provider: value => isString(value) && ["cloudflare", "zrok", "lan", "none"].includes(value),
    proxyService: value => value === null || isString(value),
    proxy_service: value => value === null || isString(value)
};

const isSanitizedConfigResult: RuntimeGuard<SanitizedConfigResult> = (
    value: unknown
): value is SanitizedConfigResult => {
    if (!isRecord(value)) return false;
    for (const [key, guard] of Object.entries(REQUIRED_CONFIG_RESULT_GUARDS)) {
        if (!Object.hasOwn(value, key) || !guard(value[key])) return false;
    }
    for (const key of Object.keys(value)) {
        if (Object.hasOwn(REQUIRED_CONFIG_RESULT_GUARDS, key)) continue;
        if (!Object.hasOwn(OPTIONAL_CONFIG_RESULT_GUARDS, key)) return false;
        const optionalGuard = OPTIONAL_CONFIG_RESULT_GUARDS[key]!;
        if (value[key] !== undefined && !optionalGuard(value[key])) return false;
    }
    return true;
};

function isJsonDataValue(value: unknown, ancestors = new WeakSet<object>()): boolean {
    if (value === null || isString(value) || isBoolean(value)) return true;
    if (isNumber(value)) return Number.isFinite(value);
    if (typeof value !== "object" || ancestors.has(value)) return false;

    ancestors.add(value);
    let valid: boolean;
    if (Array.isArray(value)) {
        valid = Reflect.ownKeys(value).length === value.length + 1;
        for (let index = 0; valid && index < value.length; index += 1) {
            valid = Object.hasOwn(value, index) && isJsonDataValue(value[index], ancestors);
        }
    } else {
        valid = Object.keys(value).every(key => isJsonDataValue((value as Record<string, unknown>)[key], ancestors));
    }
    ancestors.delete(value);
    return valid;
}

const isConfigPatch: RuntimeGuard<ConfigPatch> = (value: unknown): value is ConfigPatch =>
    isRecord(value) && hasOnlyAcceptedConfigPatchKeys(value) && isJsonDataValue(value);

const isNonNegativeSafeInteger = (value: unknown): value is number =>
    isNumber(value) && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

const CONFIG_AUTHORITY_GENERATION_PATTERN =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const isConfigAuthority: RuntimeGuard<ConfigAuthority> = (value): value is ConfigAuthority =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["generation", "revision"]) &&
    isString(value.generation) &&
    CONFIG_AUTHORITY_GENERATION_PATTERN.test(value.generation) &&
    isNonNegativeSafeInteger(value.revision);

const isConfigSnapshotResult: RuntimeGuard<ConfigSnapshotResult> = (value): value is ConfigSnapshotResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["authority", "config"]) &&
    isConfigAuthority(value.authority) &&
    isSanitizedConfigResult(value.config);

const isAdminHealthService = (value: unknown): boolean => {
    if (!isRecord(value) || !isBoolean(value.ok)) return false;
    if (hasExactOwnKeys(value, ["ok"])) return true;
    if (
        !hasExactOwnKeys(value, ["ok", "classification"]) ||
        !isRecord(value.classification) ||
        !hasExactOwnKeys(value.classification, ["state", "requirement"]) ||
        (value.classification.requirement !== "required" && value.classification.requirement !== "optional")
    ) {
        return false;
    }
    return value.ok
        ? value.classification.state === "healthy"
        : value.classification.state === "degraded" || value.classification.state === "unhealthy";
};

const isAdminHealthResult: RuntimeGuard<AdminHealthResult> = (value): value is AdminHealthResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["ready", "state", "services"]) ||
        !isBoolean(value.ready) ||
        (value.state !== "healthy" && value.state !== "degraded" && value.state !== "unhealthy") ||
        !isRecord(value.services)
    ) {
        return false;
    }
    const services = Object.entries(value.services);
    return (
        services.length <= 64 &&
        services.every(([name, status]) => name.length >= 1 && name.length <= 128 && isAdminHealthService(status))
    );
};

const MAX_RUNTIME_STATUS_ITEMS = 32;
const MAX_RUNTIME_STATUS_NAME_LENGTH = 128;
const MAX_PRIVATE_API_SOLUTION_LENGTH = 2_048;

const isDeviceSummary: RuntimeGuard<DeviceSummary> = (value: unknown): value is DeviceSummary => {
    if (!isRecord(value) || !hasExactOwnKeys(value, ["id", "name", "provider", "createdAt"], ["lastActiveAt"])) {
        return false;
    }
    return (
        isBoundedString(value.id, 256) &&
        value.id.length >= 1 &&
        isString(value.name) &&
        (value.provider === "fcm" || value.provider === "webpush") &&
        isNonNegativeSafeInteger(value.createdAt) &&
        (value.lastActiveAt === undefined || isNonNegativeSafeInteger(value.lastActiveAt))
    );
};

const isListDevicesResult: RuntimeGuard<ListDevicesResult> = (value: unknown): value is ListDevicesResult =>
    isRecord(value) && hasExactOwnKeys(value, ["devices"]) && isDenseArray(value.devices, isDeviceSummary);

const isSendTestNotificationResult: RuntimeGuard<SendTestNotificationResult> = (
    value: unknown
): value is SendTestNotificationResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["total", "sent", "failed", "configured"]) &&
    isNonNegativeSafeInteger(value.total) &&
    isNonNegativeSafeInteger(value.sent) &&
    isNonNegativeSafeInteger(value.failed) &&
    value.total === value.sent + value.failed &&
    isBoolean(value.configured) &&
    (value.configured || (value.total === 0 && value.sent === 0 && value.failed === 0));

const isAdminRemoveDeviceInput: RuntimeGuard<AdminRemoveDeviceInput> = (
    value: unknown
): value is AdminRemoveDeviceInput =>
    isRecord(value) && hasExactOwnKeys(value, ["id"]) && isBoundedString(value.id, 256) && value.id.length >= 1;

const isAdminRemoveDeviceResult: RuntimeGuard<AdminRemoveDeviceResult> = (
    value: unknown
): value is AdminRemoveDeviceResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["removed"]) &&
    isBoundedString(value.removed, 256) &&
    value.removed.length >= 1;

const isPurgeDevicesResult: RuntimeGuard<PurgeDevicesResult> = (value: unknown): value is PurgeDevicesResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["removed"]) &&
    isNumber(value.removed) &&
    Number.isInteger(value.removed) &&
    value.removed >= 0;

const DEVICE_CREDENTIAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isDeviceCredentialScopes = (value: unknown): value is DeviceCredentialScope[] =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= DEVICE_CREDENTIAL_SCOPE_VALUES.length &&
    isDenseArray(value, isDeviceCredentialScope) &&
    new Set(value).size === value.length;

const isDeviceCredentialSummary: RuntimeGuard<DeviceCredentialSummary> = (
    value: unknown
): value is DeviceCredentialSummary =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["id", "deviceId", "name", "scopes", "createdAt", "lastUsedAt", "revokedAt"]) &&
    isString(value.id) &&
    DEVICE_CREDENTIAL_UUID.test(value.id) &&
    isString(value.deviceId) &&
    DEVICE_CREDENTIAL_UUID.test(value.deviceId) &&
    isBoundedString(value.name, 256) &&
    value.name.length >= 1 &&
    isDeviceCredentialScopes(value.scopes) &&
    isNonNegativeSafeInteger(value.createdAt) &&
    (value.lastUsedAt === null || isNonNegativeSafeInteger(value.lastUsedAt)) &&
    (value.revokedAt === null || isNonNegativeSafeInteger(value.revokedAt));

const isListDeviceCredentialsResult: RuntimeGuard<ListDeviceCredentialsResult> = (
    value: unknown
): value is ListDeviceCredentialsResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["credentials"]) &&
    Array.isArray(value.credentials) &&
    value.credentials.length <= 1_024 &&
    isDenseArray(value.credentials, isDeviceCredentialSummary);

const isIssueDeviceCredentialInput: RuntimeGuard<IssueDeviceCredentialInput> = (
    value: unknown
): value is IssueDeviceCredentialInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["name", "scopes"]) &&
    isBoundedString(value.name, 256) &&
    value.name.length >= 1 &&
    value.name === value.name.trim() &&
    isDeviceCredentialScopes(value.scopes);

const isRawIssueDeviceCredentialInput = (value: unknown): value is { name: string; scopes: DeviceCredentialScope[] } =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["name", "scopes"]) &&
    isString(value.name) &&
    value.name.trim().length <= 256 &&
    value.name.trim().length >= 1 &&
    isDeviceCredentialScopes(value.scopes);

const isIssueDeviceCredentialResult: RuntimeGuard<IssueDeviceCredentialResult> = (
    value: unknown
): value is IssueDeviceCredentialResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["credential", "token"]) &&
    isDeviceCredentialSummary(value.credential) &&
    isDeviceCredentialToken(value.token);

const isRevokeDeviceCredentialInput: RuntimeGuard<RevokeDeviceCredentialInput> = (
    value: unknown
): value is RevokeDeviceCredentialInput =>
    isRecord(value) && hasExactOwnKeys(value, ["id"]) && isString(value.id) && DEVICE_CREDENTIAL_UUID.test(value.id);

const isRevokeDeviceCredentialResult: RuntimeGuard<RevokeDeviceCredentialResult> = (
    value: unknown
): value is RevokeDeviceCredentialResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["revoked", "deviceId", "deviceRemoved"]) &&
    isBoolean(value.revoked) &&
    isString(value.deviceId) &&
    DEVICE_CREDENTIAL_UUID.test(value.deviceId) &&
    isBoolean(value.deviceRemoved);

const isGenerateVapidKeysResult: RuntimeGuard<GenerateVapidKeysResult> = (
    value: unknown
): value is GenerateVapidKeysResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["success", "publicKey"]) &&
    value.success === true &&
    isBoundedString(value.publicKey, 512) &&
    value.publicKey.length >= 1;

const isWebPushMutationResult: RuntimeGuard<WebPushMutationResult> = (value: unknown): value is WebPushMutationResult =>
    isRecord(value) && hasExactOwnKeys(value, ["success"]) && value.success === true;

const isBoundedString = (value: unknown, maximum: number): value is string =>
    isString(value) && value.length >= 1 && value.length <= maximum;

const isEnvironmentInfo: RuntimeGuard<EnvironmentInfo> = (value): value is EnvironmentInfo =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["version", "platform", "node", "findmyNeedsKeys", "isMinMonterey"]) &&
    isBoundedString(value.version, 128) &&
    isBoundedString(value.platform, 64) &&
    isBoundedString(value.node, 128) &&
    isBoolean(value.findmyNeedsKeys) &&
    isBoolean(value.isMinMonterey);

const ADMIN_CAPABILITY_DEPLOYMENT_MODES = new Set<string>(ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES);
const ADMIN_CAPABILITY_UNAVAILABLE_REASONS = new Set<string>(ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES);

const hasExactOrderedStringValues = (value: unknown, expected: readonly string[]): boolean =>
    isDenseArray(value, (item): item is string => isString(item)) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index]);

const isAdminCapabilityMatrixResult: RuntimeGuard<AdminCapabilityMatrixResult> = (
    value
): value is AdminCapabilityMatrixResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["schemaVersion", "runtime", "capabilities"]) ||
        value.schemaVersion !== 1 ||
        !isRecord(value.runtime) ||
        !hasExactOwnKeys(value.runtime, [
            "platform",
            "architecture",
            "deploymentMode",
            "primaryListener",
            "localAdminAvailable"
        ]) ||
        (value.runtime.platform !== "darwin" && value.runtime.platform !== "other") ||
        (value.runtime.architecture !== "arm64" &&
            value.runtime.architecture !== "x64" &&
            value.runtime.architecture !== "other") ||
        !isString(value.runtime.deploymentMode) ||
        !ADMIN_CAPABILITY_DEPLOYMENT_MODES.has(value.runtime.deploymentMode) ||
        (value.runtime.primaryListener !== "loopback" && value.runtime.primaryListener !== "all_interfaces") ||
        !isBoolean(value.runtime.localAdminAvailable) ||
        !isDenseArray(value.capabilities, (entry): entry is Record<string, unknown> => isRecord(entry)) ||
        value.capabilities.length !== ADMIN_CAPABILITY_DEFINITIONS.length
    ) {
        return false;
    }

    return value.capabilities.every((entry, index) => {
        const expected = ADMIN_CAPABILITY_DEFINITIONS[index];
        if (
            !expected ||
            !hasExactOwnKeys(entry, [
                "id",
                "label",
                "description",
                "status",
                "transports",
                "listeners",
                "architectures",
                "modes",
                "liveValidation",
                "availability",
                "unavailableReason"
            ]) ||
            entry.id !== expected.id ||
            entry.label !== expected.label ||
            entry.description !== expected.description ||
            entry.status !== expected.status ||
            entry.liveValidation !== liveValidationForCapabilityStatus(expected.status) ||
            !hasExactOrderedStringValues(entry.transports, expected.transports) ||
            !hasExactOrderedStringValues(entry.listeners, expected.listeners) ||
            !hasExactOrderedStringValues(entry.architectures, expected.architectures) ||
            !hasExactOrderedStringValues(entry.modes, expected.modes)
        ) {
            return false;
        }
        const staticUnavailableReason = staticUnavailableReasonForCapability(
            expected,
            value.runtime as unknown as AdminCapabilityRuntime
        );
        if (staticUnavailableReason) {
            return entry.availability === "unavailable" && entry.unavailableReason === staticUnavailableReason;
        }
        const requiredRuntimeUnavailableReason = requiredRuntimeUnavailableReasonForCapability(
            expected.id,
            value.runtime as unknown as AdminCapabilityRuntime
        );
        if (requiredRuntimeUnavailableReason) {
            return entry.availability === "unavailable" && entry.unavailableReason === requiredRuntimeUnavailableReason;
        }
        if (entry.availability === "available") return entry.unavailableReason === null;
        if (
            entry.availability !== "unavailable" ||
            !isString(entry.unavailableReason) ||
            !ADMIN_CAPABILITY_UNAVAILABLE_REASONS.has(entry.unavailableReason)
        ) {
            return false;
        }
        if (entry.status === "unsupported") return entry.unavailableReason === "unsupported";
        if (entry.status === "deferred") return entry.unavailableReason === "deferred";
        return isAllowedDynamicUnavailableReasonForCapability(
            expected.id,
            value.runtime as unknown as AdminCapabilityRuntime,
            entry.unavailableReason as AdminCapabilityUnavailableReason
        );
    });
};

const isRuntimeIdentityResult: RuntimeGuard<RuntimeIdentityResult> = (value): value is RuntimeIdentityResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["computerId", "imessageAccount"]) ||
        !isBoundedString(value.computerId, RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH) ||
        !isRecord(value.imessageAccount)
    ) {
        return false;
    }

    const account = value.imessageAccount;
    if (account.status === "detected") {
        return (
            hasExactOwnKeys(account, ["status", "address"]) &&
            isBoundedString(account.address, RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH)
        );
    }
    return (
        (account.status === "not_detected" || account.status === "unavailable") && hasExactOwnKeys(account, ["status"])
    );
};

const KEEP_AWAKE_RUNTIME_STATE_SET = new Set<string>(KEEP_AWAKE_RUNTIME_STATES);
const isKeepAwakeRuntimeStatus: RuntimeGuard<KeepAwakeRuntimeStatus> = (value): value is KeepAwakeRuntimeStatus =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["configuredEnabled", "state"]) &&
    isBoolean(value.configuredEnabled) &&
    isString(value.state) &&
    KEEP_AWAKE_RUNTIME_STATE_SET.has(value.state);

const AUTO_START_RUNTIME_STATE_SET = new Set<string>(AUTO_START_RUNTIME_STATES);
const isAutoStartRuntimeStatus: RuntimeGuard<AutoStartRuntimeStatus> = (value): value is AutoStartRuntimeStatus => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["configuredMethod", "state"]) ||
        !isString(value.state) ||
        !AUTO_START_RUNTIME_STATE_SET.has(value.state)
    ) {
        return false;
    }
    if (value.configuredMethod === null) return value.state === "not_reconciled";
    if (value.configuredMethod === "login-item") {
        return (
            value.state === "reconciling" ||
            value.state === "enabled_next_login" ||
            value.state === "program_unavailable" ||
            value.state === "failed" ||
            value.state === "outcome_unconfirmed"
        );
    }
    if (value.configuredMethod === "unset") {
        return (
            value.state === "reconciling" ||
            value.state === "disabled_next_login" ||
            value.state === "failed" ||
            value.state === "outcome_unconfirmed"
        );
    }
    return false;
};

const isFcmStatus: RuntimeGuard<FcmStatus> = (value): value is FcmStatus => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["configured", "projectId", "clientEmail", "oauthClientConfigured"]) ||
        !isBoolean(value.configured) ||
        !isBoolean(value.oauthClientConfigured) ||
        !(value.projectId === null || isBoundedString(value.projectId, 256)) ||
        !(value.clientEmail === null || isBoundedString(value.clientEmail, 512)) ||
        (value.projectId === null) !== (value.clientEmail === null)
    ) {
        return false;
    }
    return !value.configured || value.projectId !== null;
};

const isWebPushStatus: RuntimeGuard<WebPushStatus> = (value): value is WebPushStatus =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["publicKey", "enabled", "configured", "subject"]) &&
    (value.publicKey === null || isBoundedString(value.publicKey, 512)) &&
    isBoolean(value.enabled) &&
    isBoolean(value.configured) &&
    isString(value.subject) &&
    value.subject.length <= 2_048 &&
    (!value.configured || value.publicKey !== null);

const isAttachmentCacheInfo: RuntimeGuard<AttachmentCacheInfo> = (value): value is AttachmentCacheInfo =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["count", "size"]) &&
    isNonNegativeSafeInteger(value.count) &&
    isNonNegativeSafeInteger(value.size) &&
    (value.count !== 0 || value.size === 0);

const isAttachmentCacheClearResult: RuntimeGuard<AttachmentCacheClearResult> = (
    value
): value is AttachmentCacheClearResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["removed", "bytesFreed", "remaining"]) &&
    isNonNegativeSafeInteger(value.removed) &&
    isNonNegativeSafeInteger(value.bytesFreed) &&
    isAttachmentCacheInfo(value.remaining) &&
    (value.removed !== 0 || value.bytesFreed === 0);

const isStatisticsRange = (value: unknown): value is StatisticsSnapshotInput["range"] =>
    value === "all-time" ||
    value === "today" ||
    value === "7-days" ||
    value === "30-days" ||
    value === "180-days" ||
    value === "365-days";

const isStatisticsSnapshotResult = (
    value: unknown,
    expectedRange: StatisticsSnapshotInput["range"]
): value is StatisticsSnapshotResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, [
        "range",
        "after",
        "messageCount",
        "chatCount",
        "handleCount",
        "attachmentCount",
        "imageCount",
        "videoCount",
        "locationCount",
        "topGroup",
        "bestFriend"
    ]) &&
    value.range === expectedRange &&
    isStatisticsRange(value.range) &&
    (value.range === "all-time" ? value.after === null : isNonNegativeSafeInteger(value.after)) &&
    isNonNegativeSafeInteger(value.messageCount) &&
    isNonNegativeSafeInteger(value.chatCount) &&
    isNonNegativeSafeInteger(value.handleCount) &&
    isNonNegativeSafeInteger(value.attachmentCount) &&
    isNonNegativeSafeInteger(value.imageCount) &&
    isNonNegativeSafeInteger(value.videoCount) &&
    isNonNegativeSafeInteger(value.locationCount) &&
    isString(value.topGroup) &&
    value.topGroup.length <= 2_048 &&
    isString(value.bestFriend) &&
    value.bestFriend.length <= 2_048;

const isSetFcmServiceAccountInput: RuntimeGuard<SetFcmServiceAccountInput> = (
    value
): value is SetFcmServiceAccountInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["projectId", "clientEmail", "privateKey"]) &&
    isBoundedString(value.projectId, 256) &&
    isBoundedString(value.clientEmail, 512) &&
    isBoundedString(value.privateKey, 32_768);

export const FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES = 256 * 1024;

type FcmOwnDataValue = { ok: true; value: unknown } | { ok: false };

function fcmOwnDataValue(record: Record<string, unknown>, key: string): FcmOwnDataValue {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { ok: true, value: undefined };
    return Object.hasOwn(descriptor, "value") ? { ok: true, value: descriptor.value } : { ok: false };
}

/** Parse and detach the three credential fields from a Firebase service-account file or record. */
export function parseFcmServiceAccountCredential(input: unknown): SetFcmServiceAccountInput | null {
    try {
        let value = input;
        if (isString(input)) {
            if (
                input.length > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES ||
                new TextEncoder().encode(input).byteLength > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES ||
                input.trim() === ""
            )
                return null;
            value = JSON.parse(input) as unknown;
        }
        if (!isRecord(value)) return null;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return null;

        const snakeProjectId = fcmOwnDataValue(value, "project_id");
        const camelProjectId = fcmOwnDataValue(value, "projectId");
        const snakeClientEmail = fcmOwnDataValue(value, "client_email");
        const camelClientEmail = fcmOwnDataValue(value, "clientEmail");
        const snakePrivateKey = fcmOwnDataValue(value, "private_key");
        const camelPrivateKey = fcmOwnDataValue(value, "privateKey");
        if (
            !snakeProjectId.ok ||
            !camelProjectId.ok ||
            !snakeClientEmail.ok ||
            !camelClientEmail.ok ||
            !snakePrivateKey.ok ||
            !camelPrivateKey.ok
        )
            return null;

        const candidate = {
            projectId: snakeProjectId.value ?? camelProjectId.value,
            clientEmail: snakeClientEmail.value ?? camelClientEmail.value,
            privateKey: snakePrivateKey.value ?? camelPrivateKey.value
        };
        return isSetFcmServiceAccountInput(candidate) ? candidate : null;
    } catch {
        return null;
    }
}

const isSetFcmServiceAccountResult: RuntimeGuard<SetFcmServiceAccountResult> = (
    value
): value is SetFcmServiceAccountResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["success", "projectId", "clientEmail"]) &&
    value.success === true &&
    isBoundedString(value.projectId, 256) &&
    isBoundedString(value.clientEmail, 512);

const isFcmMutationResult: RuntimeGuard<FcmMutationResult> = (value: unknown): value is FcmMutationResult =>
    isRecord(value) && hasExactOwnKeys(value, ["success"]) && value.success === true;

const isPublicIpResult: RuntimeGuard<PublicIpResult> = (value): value is PublicIpResult =>
    isRecord(value) && hasExactOwnKeys(value, ["ip"]) && (value.ip === null || isCanonicalGloballyPublicIpv4(value.ip));

const isCloudflareDdnsSyncResult: RuntimeGuard<CloudflareDdnsSyncResult> = (
    value
): value is CloudflareDdnsSyncResult => {
    if (
        !isRecord(value) ||
        !isBoolean(value.ok) ||
        !isBoolean(value.changed) ||
        !isBoundedString(value.message, 2_048)
    ) {
        return false;
    }
    if (!value.ok) {
        return hasExactOwnKeys(value, ["ok", "changed", "message"]);
    }
    if (!value.changed && hasExactOwnKeys(value, ["ok", "changed", "message"])) return true;
    if (!value.changed) {
        return (
            hasExactOwnKeys(value, ["ok", "changed", "ip", "record", "message"]) &&
            isCanonicalGloballyPublicIpv4(value.ip) &&
            isBoundedString(value.record, 253)
        );
    }
    return (
        hasExactOwnKeys(value, ["ok", "changed", "ip", "record", "message"], ["previous"]) &&
        isCanonicalGloballyPublicIpv4(value.ip) &&
        isBoundedString(value.record, 253) &&
        (value.previous === undefined || (isString(value.previous) && value.previous.length <= 45))
    );
};

const isActivateLanResult: RuntimeGuard<ActivateLanResult> = (value): value is ActivateLanResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["success", "serverAddress", "proxyService", "tunnelProvider", "restartRequired"]) &&
    value.success === true &&
    isCanonicalLanServerAddress(value.serverAddress) &&
    value.proxyService === "lan-url" &&
    value.tunnelProvider === "none" &&
    value.restartRequired === true;

const isZrokStartResult: RuntimeGuard<ZrokStartResult> = (value): value is ZrokStartResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["running", "url", "available", "readiness"]) ||
        !isBoolean(value.running) ||
        !isBoolean(value.available) ||
        !isString(value.readiness) ||
        !["disabled", "unavailable", "ready", "timed_out", "exited", "error", "stopped"].includes(value.readiness) ||
        (value.url !== null && !isCredentialFreeHttpsUrl(value.url))
    ) {
        return false;
    }
    if (value.readiness === "ready") return value.running && value.url !== null;
    if (["disabled", "unavailable", "timed_out", "exited", "stopped"].includes(value.readiness)) {
        return !value.running && value.url === null;
    }
    return value.running || value.url === null;
};

function checkedFcmOAuthClientInput(operation: string, input: unknown): SetFcmOAuthClientInput {
    try {
        const detached: unknown = structuredClone(input);
        if (!isRecord(detached) || !hasExactOwnKeys(detached, [], ["clientId", "clientSecret"])) {
            throw new Error("invalid input");
        }
        const normalize = (value: unknown, maximum: number): string | undefined => {
            if (value === undefined) return undefined;
            if (!isString(value) || value.length > maximum) throw new Error("invalid input");
            return value.trim() || undefined;
        };
        const clientId = normalize(detached.clientId, 2_048);
        const clientSecret = normalize(detached.clientSecret, 4_096);
        if (clientId !== undefined && (clientId.length > 1_024 || !/^[A-Za-z0-9._-]+$/.test(clientId))) {
            throw new Error("invalid input");
        }
        return {
            ...(clientId === undefined ? {} : { clientId }),
            ...(clientSecret === undefined ? {} : { clientSecret })
        };
    } catch {
        throw new AdminContractViolationError(`${operation} input`);
    }
}

const isSetFcmOAuthClientResult: RuntimeGuard<SetFcmOAuthClientResult> = (
    value: unknown
): value is SetFcmOAuthClientResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["success", "configured"]) &&
    value.success === true &&
    isBoolean(value.configured);

const FIREBASE_SETUP_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
    FIREBASE_SETUP_MISSING_CLIENT_MESSAGE,
    FIREBASE_SETUP_START_FAILED_MESSAGE
]);
const isStartFirebaseSetupResult: RuntimeGuard<StartFirebaseSetupResult> = (
    value: unknown
): value is StartFirebaseSetupResult => {
    if (!isRecord(value)) return false;
    if (value.success === true) {
        return (
            hasExactOwnKeys(value, ["success", "url"]) &&
            isBoundedString(value.url, 2_048) &&
            isGoogleFirebaseConsentUrl(value.url)
        );
    }
    return (
        value.success === false &&
        hasExactOwnKeys(value, ["success", "message"]) &&
        isString(value.message) &&
        FIREBASE_SETUP_FAILURE_MESSAGES.has(value.message)
    );
};

type NonErrorFirebaseSetupState = Exclude<FirebaseSetupState, { status: "error" }>;
const isNonErrorFirebaseSetupState: RuntimeGuard<NonErrorFirebaseSetupState> = (
    value: unknown
): value is NonErrorFirebaseSetupState => {
    if (!isRecord(value) || !isString(value.status)) return false;
    if (value.status === "idle" || value.status === "awaiting-consent") {
        return hasExactOwnKeys(value, ["status"]);
    }
    if (value.status === "provisioning") {
        return hasExactOwnKeys(value, ["status", "step"]) && isBoundedString(value.step, 512);
    }
    if (value.status === "completed") {
        return hasExactOwnKeys(value, ["status", "projectId"]) && isBoundedString(value.projectId, 256);
    }
    return false;
};

/** Validate and detach one untrusted Firebase setup snapshot without exposing provider errors. */
export function parseFirebaseSetupState(value: unknown): FirebaseSetupState | null {
    try {
        const detached = snapshotPlainDataGraph(value);
        if (detached === PLAIN_DATA_REJECTED) return null;
        if (isNonErrorFirebaseSetupState(detached)) return detached;
        if (
            isRecord(detached) &&
            detached.status === "error" &&
            hasExactOwnKeys(detached, ["status", "error"]) &&
            isBoundedString(detached.error, 512)
        ) {
            return { status: "error", error: FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE };
        }
    } catch {
        // Hostile reflection failures and malformed graphs share the same null boundary.
    }
    return null;
}

function checkedFirebaseSetupState(operation: string, value: unknown): FirebaseSetupState {
    const parsed = parseFirebaseSetupState(value);
    if (parsed !== null) return parsed;
    throw new AdminContractViolationError(operation);
}

const isContact: RuntimeGuard<Contact> = (value: unknown): value is Contact => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, [
            "id",
            "displayName",
            "firstName",
            "lastName",
            "phoneNumbers",
            "emails",
            "hasAvatar",
            "avatarEtag"
        ])
    )
        return false;
    return (
        isString(value.id) &&
        value.id.length >= 1 &&
        isString(value.displayName) &&
        (value.firstName === null || isString(value.firstName)) &&
        (value.lastName === null || isString(value.lastName)) &&
        isDenseArray(value.phoneNumbers, (item): item is string => isString(item)) &&
        isDenseArray(value.emails, (item): item is string => isString(item)) &&
        isBoolean(value.hasAvatar) &&
        (value.avatarEtag === null || (isString(value.avatarEtag) && /^[a-f0-9]{40}$/.test(value.avatarEtag)))
    );
};

const isContactsResult: RuntimeGuard<ContactsResult> = (value: unknown): value is ContactsResult =>
    isRecord(value) && hasExactOwnKeys(value, ["contacts"]) && isDenseArray(value.contacts, isContact);

const PERMISSION_STATUSES = new Set(["authorized", "denied", "restricted", "not determined"]);
const isContactPermissionResult: RuntimeGuard<ContactPermissionResult> = (
    value: unknown
): value is ContactPermissionResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["status"]) &&
    isString(value.status) &&
    PERMISSION_STATUSES.has(value.status);

const isPermissionStatus = (value: unknown): value is PermissionsResult[number] =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["name", "pass"]) &&
    isBoundedString(value.name, MAX_RUNTIME_STATUS_NAME_LENGTH) &&
    value.name.length >= 1 &&
    isBoolean(value.pass);

const isPermissionsResult: RuntimeGuard<PermissionsResult> = (value): value is PermissionsResult =>
    Array.isArray(value) && value.length <= MAX_RUNTIME_STATUS_ITEMS && isDenseArray(value, isPermissionStatus);

const isPrivateApiRequirement = (value: unknown): value is PrivateApiRequirementsResult[number] =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["name", "pass", "solution"]) &&
    isBoundedString(value.name, MAX_RUNTIME_STATUS_NAME_LENGTH) &&
    value.name.length >= 1 &&
    isBoolean(value.pass) &&
    isBoundedString(value.solution, MAX_PRIVATE_API_SOLUTION_LENGTH) &&
    value.solution.length >= 1;

const isPrivateApiRequirementsResult: RuntimeGuard<PrivateApiRequirementsResult> = (
    value
): value is PrivateApiRequirementsResult =>
    Array.isArray(value) && value.length <= MAX_RUNTIME_STATUS_ITEMS && isDenseArray(value, isPrivateApiRequirement);

const isPrivateApiStatus: RuntimeGuard<PrivateApiStatus> = (value): value is PrivateApiStatus => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(
            value,
            [
                "available",
                "connected",
                "enabled",
                "unavailable_reason",
                "ft_available",
                "ft_connected",
                "ft_enabled",
                "ft_unavailable_reason"
            ],
            ["messages_helper"]
        )
    )
        return false;
    if (
        !isBoolean(value.available) ||
        !isBoolean(value.connected) ||
        !isBoolean(value.enabled) ||
        !isBoolean(value.ft_available) ||
        !isBoolean(value.ft_connected) ||
        !isBoolean(value.ft_enabled)
    )
        return false;
    if (
        value.messages_helper !== undefined &&
        (!isRecord(value.messages_helper) ||
            !hasExactOwnKeys(value.messages_helper, ["state"]) ||
            !isString(value.messages_helper.state) ||
            !["unavailable", "not_listening", "waiting_for_authentication", "authenticated"].includes(
                value.messages_helper.state
            ))
    )
        return false;
    const messagesReasonValid = value.available
        ? value.unavailable_reason === null
        : value.unavailable_reason === "trusted_helper_unavailable";
    const faceTimeReasonValid = value.ft_available
        ? value.ft_unavailable_reason === null
        : value.ft_unavailable_reason === "trusted_helper_unavailable";
    return (
        messagesReasonValid &&
        faceTimeReasonValid &&
        (!value.connected || value.available) &&
        (!value.ft_connected || value.ft_available)
    );
};

const HELPER_TARGETS = new Set(["Messages", "FaceTime"]);
const isHelperTarget = (value: unknown): value is ReinjectHelperResult["injected"][number] =>
    isString(value) && HELPER_TARGETS.has(value);

const isHelperTargetList = (value: unknown): value is ReinjectHelperResult["injected"] =>
    Array.isArray(value) &&
    value.length <= 2 &&
    isDenseArray(value, isHelperTarget) &&
    new Set(value).size === value.length;

const isReinjectHelperResult: RuntimeGuard<ReinjectHelperResult> = (value): value is ReinjectHelperResult => {
    if (!isRecord(value) || !hasExactOwnKeys(value, ["success", "injected", "skipped", "unavailable_reason"]))
        return false;
    if (value.success === false) {
        return (
            Array.isArray(value.injected) &&
            value.injected.length === 0 &&
            isDenseArray(value.injected, isHelperTarget) &&
            Array.isArray(value.skipped) &&
            value.skipped.length === 0 &&
            isDenseArray(value.skipped, isHelperTarget) &&
            value.unavailable_reason === "trusted_helper_unavailable"
        );
    }
    if (
        value.success !== true ||
        value.unavailable_reason !== null ||
        !isHelperTargetList(value.injected) ||
        !isHelperTargetList(value.skipped)
    )
        return false;
    const injected = new Set(value.injected);
    return !value.skipped.some(target => injected.has(target));
};

const TLS_CERTIFICATE_SOURCES = new Set(["self-signed", "letsencrypt", "custom"]);
const isTlsCertificateSource = (value: unknown): value is TlsRuntimeStatus["configuredCertificateSource"] =>
    isString(value) && TLS_CERTIFICATE_SOURCES.has(value);

const isTlsPort = (value: unknown): value is number =>
    isNumber(value) && Number.isInteger(value) && value >= 1 && value <= 65_535;

const isNullableBoundedString = (value: unknown, maximum: number): value is string | null =>
    value === null || (isString(value) && value.length <= maximum);

const isCanonicalIsoDateTime = (value: unknown): value is string =>
    isString(value) &&
    value.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;

const isTlsCertificateSummary = (value: unknown): value is NonNullable<TlsRuntimeStatus["certificate"]> =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["domain", "certExpiry", "issuer", "subjectAltName"]) &&
    isNullableBoundedString(value.domain, 2_048) &&
    (value.certExpiry === null || isCanonicalIsoDateTime(value.certExpiry)) &&
    isNullableBoundedString(value.issuer, 8_192) &&
    isNullableBoundedString(value.subjectAltName, 32_768);

const isTlsRuntimeStatus: RuntimeGuard<TlsRuntimeStatus> = (value): value is TlsRuntimeStatus => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, [
            "configuredEnabled",
            "configuredPort",
            "configuredMode",
            "configuredCertificateSource",
            "serving",
            "boundPort",
            "effectiveCertificateSource",
            "certificate",
            "fallback",
            "degraded",
            "restartRequired"
        ])
    )
        return false;
    if (
        !isBoolean(value.configuredEnabled) ||
        !isTlsPort(value.configuredPort) ||
        !isTlsCertificateSource(value.configuredMode) ||
        !isTlsCertificateSource(value.configuredCertificateSource) ||
        !isBoolean(value.serving) ||
        (value.boundPort !== null && !isTlsPort(value.boundPort)) ||
        (value.effectiveCertificateSource !== null && !isTlsCertificateSource(value.effectiveCertificateSource)) ||
        (value.certificate !== null && !isTlsCertificateSummary(value.certificate)) ||
        !isBoolean(value.fallback) ||
        !isBoolean(value.degraded) ||
        !isBoolean(value.restartRequired)
    )
        return false;

    const liveFields = [
        value.boundPort !== null,
        value.effectiveCertificateSource !== null,
        value.certificate !== null
    ];
    if ((value.serving && !liveFields.every(Boolean)) || (!value.serving && liveFields.some(Boolean))) return false;
    if (!value.serving && value.fallback) return false;
    if (value.fallback && value.effectiveCertificateSource !== "self-signed") return false;
    if (value.fallback && !value.degraded) return false;
    if (value.configuredCertificateSource !== value.configuredMode && value.configuredCertificateSource !== "custom")
        return false;
    if (value.configuredEnabled !== value.serving && !value.restartRequired) return false;
    if (value.serving && value.boundPort !== value.configuredPort && !value.restartRequired) return false;
    return !(
        value.serving &&
        value.effectiveCertificateSource !== value.configuredCertificateSource &&
        !value.restartRequired
    );
};

const isRawIssueLetsEncryptInput: RuntimeGuard<IssueLetsEncryptInput> = (value): value is IssueLetsEncryptInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["email", "domain", "staging"]) &&
    isString(value.email) &&
    isString(value.domain) &&
    isBoolean(value.staging);

const isIssueLetsEncryptInput = (value: IssueLetsEncryptInput): boolean =>
    value.email.length >= 1 &&
    value.email.length <= 320 &&
    value.email.trim() === value.email &&
    value.domain.length >= 1 &&
    value.domain.length <= 253 &&
    value.domain.trim() === value.domain;

const isIssueLetsEncryptResult: RuntimeGuard<IssueLetsEncryptResult> = (value): value is IssueLetsEncryptResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["success", "certExpiry", "status"]) &&
    value.success === true &&
    isCanonicalIsoDateTime(value.certExpiry) &&
    isTlsRuntimeStatus(value.status);

const isFindMyKeyStatus = (value: unknown): boolean =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["present", "valid"]) &&
    isBoolean(value.present) &&
    isBoolean(value.valid) &&
    (!value.valid || value.present);

const isFindMyKeysStatus: RuntimeGuard<FindMyKeysStatus> = (value): value is FindMyKeysStatus =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["LocalStorage", "FMIP", "FMF"]) &&
    isFindMyKeyStatus(value.LocalStorage) &&
    isFindMyKeyStatus(value.FMIP) &&
    isFindMyKeyStatus(value.FMF);

const isImportFindMyKeysInput: RuntimeGuard<ImportFindMyKeysInput> = (value): value is ImportFindMyKeysInput =>
    isRecord(value) && hasExactOwnKeys(value, ["sourceDir"]) && isBoundedAbsoluteFindMyImportPath(value.sourceDir);

const isFindMyKeyImportResult = (value: unknown): boolean =>
    value === "imported" || value === "invalid" || value === "missing";

const isImportFindMyKeysResult: RuntimeGuard<ImportFindMyKeysResult> = (value): value is ImportFindMyKeysResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["LocalStorage", "FMIP", "FMF"]) &&
    isFindMyKeyImportResult(value.LocalStorage) &&
    isFindMyKeyImportResult(value.FMIP) &&
    isFindMyKeyImportResult(value.FMF);

function isRcsPairResult(value: unknown, started: boolean): boolean {
    if (!isRecord(value) || (started && value.started !== true)) return false;
    const exact = (...keys: string[]): boolean => hasExactOwnKeys(value, started ? ["started", ...keys] : keys);
    if (value.state === "awaiting_emoji") {
        return exact("state", "emoji") && isRcsPairingEmoji(value.emoji);
    }
    if (value.state === "failed") {
        return exact("state", "error") && value.error === RCS_PAIRING_FAILURE_MESSAGE;
    }
    if (RCS_SIDECAR_STATES.includes(value.state as (typeof RCS_SIDECAR_STATES)[number])) {
        return exact("state");
    }
    if (!started && value.state === "disabled") return exact("state");
    return (
        !started &&
        value.state === "unreachable" &&
        exact("state", "error") &&
        value.error === RCS_STATUS_UNREACHABLE_MESSAGE
    );
}

const isRcsPairStatusResult: RuntimeGuard<RcsPairStatusResult> = (value): value is RcsPairStatusResult =>
    isRcsPairResult(value, false);

const isRcsCookieInput: RuntimeGuard<RcsReauthCookiesInput> = (value): value is RcsReauthCookiesInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["cookies"]) &&
    isBoundedString(value.cookies, RCS_REAUTH_COOKIES_MAX_LENGTH) &&
    value.cookies.length >= 1;

const isRcsPairStartInput: RuntimeGuard<RcsPairStartInput> = (value): value is RcsPairStartInput =>
    isRcsCookieInput(value) && value.cookies.trim().length > 0;

const isRcsPairStartResult: RuntimeGuard<RcsPairStartResult> = (value): value is RcsPairStartResult =>
    isRcsPairResult(value, true);

const RCS_UNPAIR_BOOLEAN_KEYS = ["resumed", "localDataCleared", "databaseCleared", "mediaCleared"] as const;
const RCS_UNPAIR_KEYS = ["unpaired", "quiesced", ...RCS_UNPAIR_BOOLEAN_KEYS] as const;

const isRcsUnpairResult: RuntimeGuard<RcsUnpairResult> = (value): value is RcsUnpairResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, RCS_UNPAIR_KEYS) &&
    value.unpaired === true &&
    value.quiesced === true &&
    RCS_UNPAIR_BOOLEAN_KEYS.every(key => isBoolean(value[key])) &&
    value.localDataCleared === (value.databaseCleared && value.mediaCleared);

const isMessageBackupId = (value: unknown): value is string =>
    isBoundedString(value, MESSAGE_BACKUP_ID_MAX_LENGTH) && value.length >= 1 && value.trim().length > 0;

const isMessageBackupString = (value: unknown): value is string =>
    isString(value) && value.length <= MESSAGE_BACKUP_STRING_MAX_LENGTH;

const isMessageBackupTimestamp = (value: unknown): value is number =>
    isNonNegativeSafeInteger(value) && value <= MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX;

export const MESSAGE_BACKUP_FAILURE_MESSAGE = "Backup failed. Check the destination settings and try again.";

const NEW_LOG_MESSAGE_MAX_BYTES = 16 * 1024;
const NEW_LOG_TYPE_PATTERN = /^[a-z]{1,16}$/u;

export type NewLogEvent = RendererLogEntry;

const isNewLogMessage = (value: unknown): value is string =>
    isString(value) &&
    value.length <= NEW_LOG_MESSAGE_MAX_BYTES &&
    new TextEncoder().encode(value).byteLength <= NEW_LOG_MESSAGE_MAX_BYTES;

const isNewLogType = (value: unknown): value is string => isString(value) && NEW_LOG_TYPE_PATTERN.test(value);

const isNewLogEvent: RuntimeGuard<NewLogEvent> = (value): value is NewLogEvent =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["message", "type"]) &&
    isNewLogMessage(value.message) &&
    isNewLogType(value.type);

/** Validate and detach one untrusted Electron log event before renderer state observes it. */
export function parseNewLogEvent(value: unknown): NewLogEvent | null {
    try {
        if (!isRecord(value)) return null;
        const keys = Reflect.ownKeys(value);
        if (keys.length !== 2 || !keys.every(key => key === "message" || key === "type")) return null;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return null;
        const message = Object.getOwnPropertyDescriptor(value, "message");
        const type = Object.getOwnPropertyDescriptor(value, "type");
        if (
            !message ||
            !message.enumerable ||
            !Object.hasOwn(message, "value") ||
            !isNewLogMessage(message.value) ||
            !type ||
            !type.enumerable ||
            !Object.hasOwn(type, "value") ||
            !isNewLogType(type.value)
        )
            return null;
        const detached: unknown = structuredClone(value);
        return isNewLogEvent(detached) ? detached : null;
    } catch {
        // Accessors, proxies, reflection/clone failures, and hostile graphs fail closed.
        return null;
    }
}

type MessageBackupEventIdentity = {
    runId: string;
    trigger: "manual" | "scheduled";
};

type MessageBackupRunningStatusEvent = MessageBackupEventIdentity & {
    state: "running";
} & (
        | {
              phase: "mounting" | "snapshot" | "conversations";
              copied?: never;
              total?: never;
          }
        | {
              phase: "attachments";
              copied?: never;
              total?: never;
          }
        | {
              phase: "attachments";
              copied: number;
              total: number;
          }
    );

type MessageBackupSuccessStatusEvent = MessageBackupEventIdentity & {
    state: "success";
    finishedAt: number;
    snapshotName: string;
    snapshotBytes: number;
    chatsExported: number;
    chatsSkipped: number;
    attachmentsCopied: number;
    attachmentsMissing: number;
    bytesCopied: number;
};

type MessageBackupFailedStatusEvent = MessageBackupEventIdentity & {
    state: "failed";
    error: typeof MESSAGE_BACKUP_FAILURE_MESSAGE;
};

export type MessageBackupStatusEvent =
    MessageBackupRunningStatusEvent | MessageBackupSuccessStatusEvent | MessageBackupFailedStatusEvent;

const isMessageBackupEventIdentity = (
    value: Record<string, unknown>
): value is Record<string, unknown> & MessageBackupEventIdentity =>
    isMessageBackupId(value.runId) && (value.trigger === "manual" || value.trigger === "scheduled");

const isMessageBackupStatusEvent: RuntimeGuard<MessageBackupStatusEvent> = (
    value
): value is MessageBackupStatusEvent => {
    if (!isRecord(value) || !isMessageBackupEventIdentity(value)) return false;

    if (value.state === "running") {
        if (
            value.phase !== "mounting" &&
            value.phase !== "snapshot" &&
            value.phase !== "conversations" &&
            value.phase !== "attachments"
        )
            return false;

        const hasProgress = Object.hasOwn(value, "copied") || Object.hasOwn(value, "total");
        if (!hasProgress) {
            return hasExactOwnKeys(value, ["state", "phase", "runId", "trigger"]);
        }
        return (
            value.phase === "attachments" &&
            hasExactOwnKeys(value, ["state", "phase", "runId", "trigger", "copied", "total"]) &&
            isNonNegativeSafeInteger(value.copied) &&
            isNonNegativeSafeInteger(value.total)
        );
    }

    if (value.state === "success") {
        return (
            hasExactOwnKeys(value, [
                "state",
                "runId",
                "trigger",
                "finishedAt",
                "snapshotName",
                "snapshotBytes",
                "chatsExported",
                "chatsSkipped",
                "attachmentsCopied",
                "attachmentsMissing",
                "bytesCopied"
            ]) &&
            isMessageBackupTimestamp(value.finishedAt) &&
            isMessageBackupString(value.snapshotName) &&
            isNonNegativeSafeInteger(value.snapshotBytes) &&
            isNonNegativeSafeInteger(value.chatsExported) &&
            isNonNegativeSafeInteger(value.chatsSkipped) &&
            isNonNegativeSafeInteger(value.attachmentsCopied) &&
            isNonNegativeSafeInteger(value.attachmentsMissing) &&
            isNonNegativeSafeInteger(value.bytesCopied)
        );
    }

    return (
        value.state === "failed" &&
        hasExactOwnKeys(value, ["state", "runId", "trigger", "error"]) &&
        value.error === MESSAGE_BACKUP_FAILURE_MESSAGE
    );
};

/** Validate and detach one untrusted message-backup socket event. */
export function parseMessageBackupStatusEvent(value: unknown): MessageBackupStatusEvent | null {
    try {
        const detached = snapshotPlainDataGraph(value);
        if (detached === PLAIN_DATA_REJECTED) return null;
        return isMessageBackupStatusEvent(detached) ? detached : null;
    } catch {
        // Hostile reflection failures and malformed/cyclic graphs fail closed.
        return null;
    }
}

const isMessageBackupRun: RuntimeGuard<MessageBackupRun> = (value): value is MessageBackupRun =>
    isRecord(value) &&
    hasExactOwnKeys(
        value,
        ["id", "trigger", "status", "startedAt"],
        ["finishedAt", "error", "chatsExported", "attachmentsCopied", "bytesCopied", "snapshotName"]
    ) &&
    isMessageBackupId(value.id) &&
    (value.trigger === "manual" || value.trigger === "scheduled") &&
    (value.status === "running" || value.status === "success" || value.status === "failed") &&
    isMessageBackupTimestamp(value.startedAt) &&
    (value.finishedAt === undefined || isMessageBackupTimestamp(value.finishedAt)) &&
    (value.error === undefined || isMessageBackupString(value.error)) &&
    (value.chatsExported === undefined || isNonNegativeSafeInteger(value.chatsExported)) &&
    (value.attachmentsCopied === undefined || isNonNegativeSafeInteger(value.attachmentsCopied)) &&
    (value.bytesCopied === undefined || isNonNegativeSafeInteger(value.bytesCopied)) &&
    (value.snapshotName === undefined || isMessageBackupString(value.snapshotName));

const isRunMessageBackupNowResult: RuntimeGuard<RunMessageBackupNowResult> = (
    value
): value is RunMessageBackupNowResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(value, ["started", "alreadyRunning"], ["busy", "runId"]) ||
        !isBoolean(value.started) ||
        !isBoolean(value.alreadyRunning) ||
        (value.busy !== undefined && value.busy !== "backup" && value.busy !== "connection-test") ||
        (value.runId !== undefined && !isMessageBackupId(value.runId))
    )
        return false;
    if (value.started && (value.alreadyRunning || value.busy !== undefined)) return false;
    if (value.busy === "connection-test" && (value.alreadyRunning || value.runId !== undefined)) {
        return false;
    }
    return value.started || value.alreadyRunning || value.busy !== undefined || value.runId === undefined;
};

const isMessageBackupStatusResult: RuntimeGuard<MessageBackupStatusResult> = (
    value
): value is MessageBackupStatusResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["running", "testing", "runId", "nextDueAt", "runs"]) &&
    isBoolean(value.running) &&
    isBoolean(value.testing) &&
    !(value.running && value.testing) &&
    (value.runId === null || isMessageBackupId(value.runId)) &&
    (value.running || value.runId === null) &&
    (value.nextDueAt === null || isMessageBackupTimestamp(value.nextDueAt)) &&
    Array.isArray(value.runs) &&
    value.runs.length <= MESSAGE_BACKUP_STATUS_RUNS_MAX_LENGTH &&
    isDenseArray(value.runs, isMessageBackupRun);

const isTestMessageBackupConnectionResult: RuntimeGuard<TestMessageBackupConnectionResult> = (
    value
): value is TestMessageBackupConnectionResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["ok", "root"]) &&
    value.ok === true &&
    isBoundedString(value.root, MESSAGE_BACKUP_STRING_MAX_LENGTH) &&
    value.root.length >= 1 &&
    value.root.trim().length > 0;

const isWebhookEvents = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length <= 64 &&
    isDenseArray(value, (event): event is string => isBoundedString(event, 128) && event.length >= 1);

const isWebhookInputUrl = (value: unknown): value is string =>
    isBoundedString(value, 2_048) && value.length >= 1 && isPublicHttpsUrl(value);

const isLegacyWebhookOutputUrl = (value: unknown): value is string => {
    if (!isString(value) || value.length < 1 || value.length > 2_048) return false;
    try {
        new URL(value);
        return true;
    } catch {
        return false;
    }
};

const isWebhookResult: RuntimeGuard<WebhookResult> = (value): value is WebhookResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["id", "url", "events", "createdAt", "lastUsedAt", "secretConfigured"]) &&
    isWebhookDeletionId(value.id) &&
    isLegacyWebhookOutputUrl(value.url) &&
    isWebhookEvents(value.events) &&
    isNonNegativeSafeInteger(value.createdAt) &&
    (value.lastUsedAt === null || isNonNegativeSafeInteger(value.lastUsedAt)) &&
    isBoolean(value.secretConfigured);

const isListWebhooksResult: RuntimeGuard<ListWebhooksResult> = (value): value is ListWebhooksResult =>
    isRecord(value) && hasExactOwnKeys(value, ["webhooks"]) && isDenseArray(value.webhooks, isWebhookResult);

const isCreateWebhookInput: RuntimeGuard<CreateWebhookInput> = (value): value is CreateWebhookInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["url"], ["events", "secret"]) &&
    isWebhookInputUrl(value.url) &&
    (value.events === undefined || isWebhookEvents(value.events)) &&
    (value.secret === undefined || (isBoundedString(value.secret, 4_096) && value.secret.length >= 1));

const isUpdateWebhookInput: RuntimeGuard<UpdateWebhookInput> = (value): value is UpdateWebhookInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["id"], ["url", "events", "secret"]) &&
    isWebhookDeletionId(value.id) &&
    (value.url === undefined || isWebhookInputUrl(value.url)) &&
    (value.events === undefined || isWebhookEvents(value.events)) &&
    (value.secret === undefined ||
        value.secret === null ||
        (isBoundedString(value.secret, 4_096) && value.secret.length >= 1)) &&
    (value.url !== undefined || value.events !== undefined || value.secret !== undefined);

const isDeleteWebhookInput: RuntimeGuard<DeleteWebhookInput> = (value): value is DeleteWebhookInput =>
    isRecord(value) && hasExactOwnKeys(value, ["id"]) && isWebhookDeletionId(value.id);

const isDeleteWebhookResult: RuntimeGuard<DeleteWebhookResult> = (value): value is DeleteWebhookResult =>
    isRecord(value) && hasExactOwnKeys(value, ["removed"]) && value.removed === true;

type SchedulingChat = SchedulingChatsResult["chats"][number];
type SchedulingHandle = SchedulingChat["participants"][number];

const isSchedulingHandle: RuntimeGuard<SchedulingHandle> = (value): value is SchedulingHandle =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["address", "country", "uncanonicalizedId", "service"]) &&
    isString(value.address) &&
    (value.country === null || isString(value.country)) &&
    (value.uncanonicalizedId === null || isString(value.uncanonicalizedId)) &&
    (value.service === null || isString(value.service));

const isSchedulingChat: RuntimeGuard<SchedulingChat> = (value): value is SchedulingChat =>
    isRecord(value) &&
    hasExactOwnKeys(
        value,
        ["guid", "chatIdentifier", "displayName", "style", "isArchived", "groupId", "participants"],
        ["backgroundChannelGuid", "lastReadMessageTimestamp", "providerEpoch"]
    ) &&
    isString(value.guid) &&
    (value.providerEpoch === undefined || isCanonicalRcsProviderEpoch(value.providerEpoch)) &&
    (value.chatIdentifier === null || isString(value.chatIdentifier)) &&
    (value.displayName === null || isString(value.displayName)) &&
    (value.style === null || (isNumber(value.style) && Number.isFinite(value.style))) &&
    isBoolean(value.isArchived) &&
    (value.groupId === null || isString(value.groupId)) &&
    isDenseArray(value.participants, isSchedulingHandle) &&
    (value.backgroundChannelGuid === undefined ||
        value.backgroundChannelGuid === null ||
        isString(value.backgroundChannelGuid)) &&
    (value.lastReadMessageTimestamp === undefined ||
        value.lastReadMessageTimestamp === null ||
        (isNumber(value.lastReadMessageTimestamp) && Number.isFinite(value.lastReadMessageTimestamp)));

const isSchedulingChatsResult: RuntimeGuard<SchedulingChatsResult> = (value): value is SchedulingChatsResult =>
    isRecord(value) && hasExactOwnKeys(value, ["chats"]) && isDenseArray(value.chats, isSchedulingChat);

const SCHEDULED_MESSAGE_UUID = /^[0-9a-f]{8}\b-[0-9a-f]{4}\b-[0-9a-f]{4}\b-[0-9a-f]{4}\b-[0-9a-f]{12}$/i;
const isScheduledMessageMethod = (value: unknown): boolean =>
    value === "private-api" || value === "apple-script" || value === "narrow-attachment";
const isScheduledMessageIntervalType = (value: unknown): boolean =>
    value === "hourly" || value === "daily" || value === "weekly" || value === "monthly" || value === "yearly";

const isScheduledMessageScheduleInput = (value: unknown): boolean => {
    if (!isRecord(value)) return false;
    if (value.type === "once") return hasExactOwnKeys(value, ["type"]);
    return (
        value.type === "recurring" &&
        hasExactOwnKeys(value, ["type", "interval", "intervalType"]) &&
        isNumber(value.interval) &&
        Number.isInteger(value.interval) &&
        value.interval > 0 &&
        isScheduledMessageIntervalType(value.intervalType)
    );
};

function hasValidScheduledMessageFidelity(value: Record<string, unknown>, allowAttachmentRemoval: boolean): boolean {
    const name = value.attachmentName;
    const data = value.attachmentData;
    const preserves = name === undefined && data === undefined;
    const removes = allowAttachmentRemoval && name === null && data === null;
    const replaces = isString(name) && name.length >= 1 && isString(data) && isCanonicalBase64(data);
    if (!preserves && !removes && !replaces) return false;
    return (
        value.method !== "apple-script" ||
        !(name || value.subject || value.effectId || value.selectedMessageGuid || value.partIndex !== undefined)
    );
}

const isCreateScheduledMessageInput: RuntimeGuard<CreateScheduledMessageInput> = (
    value: unknown
): value is CreateScheduledMessageInput =>
    isRecord(value) &&
    hasExactOwnKeys(
        value,
        ["chatGuid", "text", "scheduledFor"],
        [
            "schedule",
            "subject",
            "method",
            "effectId",
            "selectedMessageGuid",
            "partIndex",
            "attachmentName",
            "attachmentData"
        ]
    ) &&
    isString(value.chatGuid) &&
    isString(value.text) &&
    isNumber(value.scheduledFor) &&
    Number.isInteger(value.scheduledFor) &&
    value.scheduledFor > 0 &&
    (value.schedule === undefined || isScheduledMessageScheduleInput(value.schedule)) &&
    (value.subject === undefined || isString(value.subject)) &&
    (value.method === undefined || isScheduledMessageMethod(value.method)) &&
    (value.effectId === undefined || isString(value.effectId)) &&
    (value.selectedMessageGuid === undefined || isString(value.selectedMessageGuid)) &&
    (value.partIndex === undefined || (isNumber(value.partIndex) && Number.isInteger(value.partIndex))) &&
    (value.attachmentName === undefined || (isString(value.attachmentName) && value.attachmentName.length >= 1)) &&
    (value.attachmentData === undefined ||
        (isString(value.attachmentData) && isCanonicalBase64(value.attachmentData))) &&
    hasValidScheduledMessageFidelity(value, false);

function isScheduledMessagePathId(value: unknown): value is string {
    if (!isString(value) || value.length < 1 || value === "." || value === "..") return false;
    try {
        encodeURIComponent(value);
        return true;
    } catch {
        return false;
    }
}

const isUpdateScheduledMessageInput: RuntimeGuard<UpdateScheduledMessageInput> = (
    value: unknown
): value is UpdateScheduledMessageInput =>
    isRecord(value) &&
    hasExactOwnKeys(
        value,
        ["id"],
        [
            "chatGuid",
            "text",
            "scheduledFor",
            "schedule",
            "subject",
            "method",
            "effectId",
            "selectedMessageGuid",
            "partIndex",
            "attachmentName",
            "attachmentData"
        ]
    ) &&
    isScheduledMessagePathId(value.id) &&
    (value.chatGuid === undefined || isString(value.chatGuid)) &&
    (value.text === undefined || isString(value.text)) &&
    (value.scheduledFor === undefined ||
        (isNumber(value.scheduledFor) && Number.isInteger(value.scheduledFor) && value.scheduledFor > 0)) &&
    (value.schedule === undefined || isScheduledMessageScheduleInput(value.schedule)) &&
    (value.subject === undefined || isString(value.subject)) &&
    (value.method === undefined || isScheduledMessageMethod(value.method)) &&
    (value.effectId === undefined || isString(value.effectId)) &&
    (value.selectedMessageGuid === undefined || isString(value.selectedMessageGuid)) &&
    (value.partIndex === undefined || (isNumber(value.partIndex) && Number.isInteger(value.partIndex))) &&
    (value.attachmentName === undefined ||
        value.attachmentName === null ||
        (isString(value.attachmentName) && value.attachmentName.length >= 1)) &&
    (value.attachmentData === undefined ||
        value.attachmentData === null ||
        (isString(value.attachmentData) && isCanonicalBase64(value.attachmentData))) &&
    hasValidScheduledMessageFidelity(value, true);

const isScheduledMessageSchedule = (value: unknown): boolean =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["type"], ["interval", "intervalType"]) &&
    (value.type === "once" || value.type === "recurring") &&
    (value.interval === undefined ||
        (isNumber(value.interval) && Number.isInteger(value.interval) && value.interval > 0)) &&
    (value.intervalType === undefined ||
        value.intervalType === "hourly" ||
        value.intervalType === "daily" ||
        value.intervalType === "weekly" ||
        value.intervalType === "monthly" ||
        value.intervalType === "yearly");

const isScheduledMessageResult: RuntimeGuard<ScheduledMessageResult> = (value): value is ScheduledMessageResult => {
    if (
        !isRecord(value) ||
        !hasExactOwnKeys(
            value,
            ["id", "chatGuid", "text", "scheduledFor", "status"],
            [
                "schedule",
                "subject",
                "method",
                "effectId",
                "selectedMessageGuid",
                "partIndex",
                "sentAt",
                "attachmentName",
                "error"
            ]
        )
    )
        return false;
    return (
        isString(value.id) &&
        SCHEDULED_MESSAGE_UUID.test(value.id) &&
        isString(value.chatGuid) &&
        isString(value.text) &&
        isNumber(value.scheduledFor) &&
        Number.isInteger(value.scheduledFor) &&
        value.scheduledFor >= 0 &&
        (value.status === "pending" ||
            value.status === "sending" ||
            value.status === "sent" ||
            value.status === "failed") &&
        (value.schedule === undefined || isScheduledMessageSchedule(value.schedule)) &&
        (value.subject === undefined || value.subject === null || isString(value.subject)) &&
        (value.method === undefined ||
            value.method === null ||
            value.method === "private-api" ||
            value.method === "apple-script") &&
        (value.effectId === undefined || value.effectId === null || isString(value.effectId)) &&
        (value.selectedMessageGuid === undefined ||
            value.selectedMessageGuid === null ||
            isString(value.selectedMessageGuid)) &&
        (value.partIndex === undefined ||
            value.partIndex === null ||
            (isNumber(value.partIndex) && Number.isInteger(value.partIndex))) &&
        (value.sentAt === undefined ||
            value.sentAt === null ||
            (isNumber(value.sentAt) && Number.isInteger(value.sentAt) && value.sentAt >= 0)) &&
        (value.attachmentName === undefined || value.attachmentName === null || isString(value.attachmentName)) &&
        (value.error === undefined || isString(value.error))
    );
};

const isListScheduledMessagesResult: RuntimeGuard<ListScheduledMessagesResult> = (
    value
): value is ListScheduledMessagesResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["scheduledMessages"]) &&
    isDenseArray(value.scheduledMessages, isScheduledMessageResult);

const isDeleteScheduledMessageInput: RuntimeGuard<DeleteScheduledMessageInput> = (
    value
): value is DeleteScheduledMessageInput => {
    if (!isRecord(value) || !hasExactOwnKeys(value, ["id"]) || !isScheduledMessagePathId(value.id)) {
        return false;
    }
    return true;
};

const RCS_STATUS_BOOLEAN_KEYS = ["available", "enabled", "running", "paired", "connected"] as const;
const RCS_STATUS_BASE_KEYS = [...RCS_STATUS_BOOLEAN_KEYS, "state"] as const;
const RCS_STATUS_ERROR_KEYS = [...RCS_STATUS_BASE_KEYS, "error"] as const;
const RCS_STATUS_RUNNING_KEYS = [
    ...RCS_STATUS_BASE_KEYS,
    "phoneID",
    "lastPhoneResponse",
    "phoneResponding",
    "browserActive"
] as const;

const isRcsStatusResult: RuntimeGuard<RcsStatusResult> = (value): value is RcsStatusResult => {
    if (!isRecord(value)) return false;
    if (!RCS_STATUS_BOOLEAN_KEYS.every(key => isBoolean(value[key]))) return false;
    const flags = value as Record<(typeof RCS_STATUS_BOOLEAN_KEYS)[number], boolean>;
    const disconnected = !flags.paired && !flags.connected;
    const stopped = !flags.running && disconnected;
    const active = flags.available && flags.enabled;
    if (value.state === "unavailable") {
        return hasExactOwnKeys(value, RCS_STATUS_BASE_KEYS) && !flags.available && stopped;
    }
    if (value.state === "disabled" || value.state === "starting") {
        return (
            hasExactOwnKeys(value, RCS_STATUS_BASE_KEYS) &&
            flags.available &&
            stopped &&
            flags.enabled === (value.state === "starting")
        );
    }
    if (value.state === "unreachable") {
        return (
            hasExactOwnKeys(value, RCS_STATUS_ERROR_KEYS) &&
            active &&
            flags.running &&
            disconnected &&
            value.error === RCS_STATUS_UNREACHABLE_MESSAGE
        );
    }
    if (value.state === "failed" && !flags.running) {
        return (
            hasExactOwnKeys(value, RCS_STATUS_ERROR_KEYS) &&
            active &&
            disconnected &&
            value.error === RCS_STATUS_LAUNCH_FAILED_MESSAGE
        );
    }
    return (
        hasExactOwnKeys(value, RCS_STATUS_RUNNING_KEYS) &&
        active &&
        flags.running &&
        RCS_SIDECAR_STATES.includes(value.state as (typeof RCS_SIDECAR_STATES)[number]) &&
        isBoundedRcsPhoneId(value.phoneID) &&
        isRcsLastPhoneResponse(value.lastPhoneResponse) &&
        isBoolean(value.phoneResponding) &&
        isBoolean(value.browserActive) &&
        (!flags.connected || (flags.paired && value.phoneID !== ""))
    );
};

const isRcsReauthCookiesResult: RuntimeGuard<RcsReauthCookiesResult> = (value): value is RcsReauthCookiesResult => {
    if (!isRecord(value)) return false;
    if (value.reauthed === true) {
        return (
            hasExactOwnKeys(value, ["reauthed", "ok", "connected"]) && value.ok === true && isBoolean(value.connected)
        );
    }
    return (
        value.reauthed === false &&
        hasExactOwnKeys(value, ["reauthed", "staged", "connected", "message"]) &&
        value.staged === true &&
        value.connected === false &&
        isBoundedString(value.message, RCS_REAUTH_MESSAGE_MAX_LENGTH) &&
        value.message.length >= 1
    );
};

const isQueryContactsInput: RuntimeGuard<QueryContactsInput> = (value: unknown): value is QueryContactsInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["addresses"]) &&
    Array.isArray(value.addresses) &&
    value.addresses.length > 0 &&
    isDenseArray(value.addresses, (address): address is string => isString(address) && address.length > 0);

const isAdminAlert: RuntimeGuard<AdminAlert> = (value: unknown): value is AdminAlert => {
    if (!isRecord(value) || !hasExactOwnKeys(value, ["id", "type", "value", "created", "isRead"])) {
        return false;
    }
    return (
        isBoundedString(value.id, 256) &&
        value.id.length >= 1 &&
        isBoundedString(value.type, 64) &&
        value.type.length >= 1 &&
        isString(value.value) &&
        value.value.length <= 16_384 &&
        isNonNegativeSafeInteger(value.created) &&
        isBoolean(value.isRead)
    );
};

const isListAlertsResult: RuntimeGuard<ListAlertsResult> = (value: unknown): value is ListAlertsResult =>
    isRecord(value) && hasExactOwnKeys(value, ["alerts"]) && isDenseArray(value.alerts, isAdminAlert);

const isClearAlertsResult: RuntimeGuard<ClearAlertsResult> = (value: unknown): value is ClearAlertsResult =>
    isRecord(value) && hasExactOwnKeys(value, ["removed"]) && isNonNegativeSafeInteger(value.removed);

const isMarkAlertsReadInput: RuntimeGuard<MarkAlertsReadInput> = (value: unknown): value is MarkAlertsReadInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["ids"]) &&
    Array.isArray(value.ids) &&
    value.ids.length <= 1_000 &&
    isDenseArray(value.ids, (id): id is string => isBoundedString(id, 256) && id.length >= 1);

const isMarkAlertsReadResult: RuntimeGuard<MarkAlertsReadResult> = (value: unknown): value is MarkAlertsReadResult =>
    isRecord(value) && hasExactOwnKeys(value, ["updated"]) && isNonNegativeSafeInteger(value.updated);

const isClearLogsResult: RuntimeGuard<ClearLogsResult> = (value: unknown): value is ClearLogsResult =>
    isRecord(value) &&
    hasExactOwnKeys(value, [
        "memoryEntriesRemoved",
        "diskFilesRemoved",
        "diskBytesRemoved",
        "memoryCleared",
        "diskCleared",
        "complete"
    ]) &&
    isNonNegativeSafeInteger(value.memoryEntriesRemoved) &&
    isNonNegativeSafeInteger(value.diskFilesRemoved) &&
    isNonNegativeSafeInteger(value.diskBytesRemoved) &&
    isBoolean(value.memoryCleared) &&
    isBoolean(value.diskCleared) &&
    isBoolean(value.complete);

function checkedValue<T>(operation: string, guard: RuntimeGuard<T>, value: unknown): T {
    try {
        // Snapshot only captured own data descriptors. The source graph is never reread after a
        // nested reflection trap, so it cannot swap a checked field for a getter before admission.
        const detached = snapshotPlainDataGraph(value);
        if (detached !== PLAIN_DATA_REJECTED && guard(detached)) return detached;
    } catch {
        // Hostile proxy/reflection failures return the same bounded error.
    }
    throw new AdminContractViolationError(operation);
}

const PLAIN_DATA_REJECTED = Symbol("plain-data-rejected");

/** Build a detached JSON-like graph without evaluating accessors or retaining source identities. */
function snapshotPlainDataGraph(value: unknown, seen = new WeakMap<object, object>()): unknown {
    if (value === null) return null;
    if (typeof value === "symbol" || typeof value === "function") return PLAIN_DATA_REJECTED;
    if (typeof value !== "object") return value;
    const existing = seen.get(value);
    if (existing) return existing;

    try {
        const isArray = Array.isArray(value);
        const expectedPrototype = isArray ? Array.prototype : Object.prototype;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== expectedPrototype && prototype !== null) return PLAIN_DATA_REJECTED;
        const descriptors = Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>;
        Object.setPrototypeOf(descriptors, null);

        let detached: Record<PropertyKey, unknown> | unknown[];
        if (isArray) {
            const length = descriptors.length;
            if (
                !length ||
                !Object.hasOwn(length, "value") ||
                !isNumber(length.value) ||
                !Number.isInteger(length.value) ||
                length.value < 0
            )
                return PLAIN_DATA_REJECTED;
            detached = new Array(length.value);
        } else {
            detached = Object.create(null) as Record<PropertyKey, unknown>;
        }
        seen.set(value, detached);

        for (const key of Reflect.ownKeys(descriptors)) {
            if (isArray && key === "length") continue;
            if (!isString(key)) return PLAIN_DATA_REJECTED;
            const descriptor = descriptors[key];
            if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
                return PLAIN_DATA_REJECTED;
            }
            const child = snapshotPlainDataGraph(descriptor.value, seen);
            if (child === PLAIN_DATA_REJECTED) return PLAIN_DATA_REJECTED;
            Object.defineProperty(detached, key, {
                value: child,
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return detached;
    } catch {
        return PLAIN_DATA_REJECTED;
    }
}

function checkedPlainDataValue<T>(operation: string, guard: RuntimeGuard<T>, value: unknown): T {
    return checkedValue(operation, guard, value);
}

/** One-release read compatibility for older daemons that still return retired config fields. */
function checkedSanitizedConfigResult(operation: string, value: unknown): SanitizedConfigResult {
    const detached = checkedPlainDataValue(operation, isRecord, value);
    for (const key of RETIRED_CONFIG_KEYS) {
        if (!Object.hasOwn(detached, key)) continue;
        if (typeof detached[key] !== RETIRED_CONFIG_RESULT_TYPES[key]) {
            throw new AdminContractViolationError(operation);
        }
        delete detached[key];
    }
    if (!isSanitizedConfigResult(detached)) throw new AdminContractViolationError(operation);
    return detached;
}

/** Validate and detach one config snapshot from HTTP or the authenticated dashboard event. */
export function parseConfigSnapshot(value: unknown): ConfigSnapshotResult | null {
    try {
        const detached = snapshotPlainDataGraph(value);
        if (detached === PLAIN_DATA_REJECTED) return null;
        return isConfigSnapshotResult(detached) ? detached : null;
    } catch {
        // Hostile reflection failures and malformed/cyclic graphs fail closed.
        return null;
    }
}

function checkedConfigSnapshotResult(operation: string, value: unknown): ConfigSnapshotResult {
    const parsed = parseConfigSnapshot(value);
    if (parsed === null) throw new AdminContractViolationError(operation);
    return parsed;
}

function checkedWebPushSubject(operation: string, value: unknown): string {
    try {
        const detached = structuredClone(value);
        return normalizeWebPushSubject(detached) as string;
    } catch {
        throw new AdminContractViolationError(`${operation} input`);
    }
}

/**
 * The daemon's Zod schemas remain authoritative for request handling and OpenAPI. This browser
 * boundary enforces the same closed wire shapes with small guards, avoiding the cost of shipping
 * the complete schema engine in the dashboard's initial bundle.
 */
type DashboardRoute = (typeof AdminDashboardRoutes)[keyof typeof AdminDashboardRoutes];
type ValueChecker = <T>(operation: string, guard: RuntimeGuard<T>, value: unknown) => T;

export function createAdminContractClient(transport: AdminContractTransport) {
    const checkedRequest = async <T>(
        operation: DashboardRoute,
        guard: RuntimeGuard<T>,
        checker: ValueChecker,
        ...body: [] | [unknown]
    ): Promise<T> => checker(operation.name, guard, await transport(operation.method, operation.path, ...body));
    const noBody =
        <T>(
            operation: DashboardRoute,
            guard: RuntimeGuard<T>,
            checker: ValueChecker = checkedValue
        ): (() => Promise<T>) =>
        () =>
            checkedRequest(operation, guard, checker);
    const emptyBody =
        <T>(
            operation: DashboardRoute,
            guard: RuntimeGuard<T>,
            checker: ValueChecker = checkedValue
        ): (() => Promise<T>) =>
        () =>
            checkedRequest(operation, guard, checker, {});
    const strictInput =
        <I, O>(
            operation: DashboardRoute,
            inputGuard: RuntimeGuard<I>,
            outputGuard: RuntimeGuard<O>,
            checker: ValueChecker = checkedValue
        ): ((input: I) => Promise<O>) =>
        async input => {
            const detached = checker(`${operation.name} input`, inputGuard, input);
            return checkedRequest(operation, outputGuard, checker, detached);
        };

    return {
        async getConfig(): Promise<SanitizedConfigResult> {
            const operation = AdminDashboardRoutes.getConfig;
            return checkedSanitizedConfigResult(operation.name, await transport(operation.method, operation.path));
        },
        async getConfigSnapshot(): Promise<ConfigSnapshotResult> {
            const operation = AdminDashboardRoutes.getConfigSnapshot;
            return checkedConfigSnapshotResult(operation.name, await transport(operation.method, operation.path));
        },
        async updateConfig(input: ConfigPatch): Promise<SanitizedConfigResult> {
            const operation = AdminDashboardRoutes.updateConfig;
            const detached = checkedPlainDataValue(`${operation.name} input`, isConfigPatch, input);
            return checkedSanitizedConfigResult(
                operation.name,
                await transport(operation.method, operation.path, detached)
            );
        },
        getAdminHealth: noBody(AdminDashboardRoutes.getAdminHealth, isAdminHealthResult, checkedPlainDataValue),
        getEnvironment: noBody(AdminDashboardRoutes.getEnvironment, isEnvironmentInfo, checkedPlainDataValue),
        getCapabilityMatrix: noBody(
            AdminDashboardRoutes.getCapabilityMatrix,
            isAdminCapabilityMatrixResult,
            checkedPlainDataValue
        ),
        getRuntimeIdentity: noBody(
            AdminDashboardRoutes.getRuntimeIdentity,
            isRuntimeIdentityResult,
            checkedPlainDataValue
        ),
        getAutoStartStatus: noBody(
            AdminDashboardRoutes.getAutoStartStatus,
            isAutoStartRuntimeStatus,
            checkedPlainDataValue
        ),
        reconcileAutoStart: emptyBody(
            AdminDashboardRoutes.reconcileAutoStart,
            isAutoStartRuntimeStatus,
            checkedPlainDataValue
        ),
        getKeepAwakeStatus: noBody(
            AdminDashboardRoutes.getKeepAwakeStatus,
            isKeepAwakeRuntimeStatus,
            checkedPlainDataValue
        ),
        reconcileKeepAwake: emptyBody(
            AdminDashboardRoutes.reconcileKeepAwake,
            isKeepAwakeRuntimeStatus,
            checkedPlainDataValue
        ),
        getFcmStatus: noBody(AdminDashboardRoutes.getFcmStatus, isFcmStatus, checkedPlainDataValue),
        getWebPushStatus: noBody(AdminDashboardRoutes.getWebPushStatus, isWebPushStatus, checkedPlainDataValue),
        getAttachmentCacheInfo: noBody(
            AdminDashboardRoutes.getAttachmentCacheInfo,
            isAttachmentCacheInfo,
            checkedPlainDataValue
        ),
        clearAttachmentCache: noBody(
            AdminDashboardRoutes.clearAttachmentCache,
            isAttachmentCacheClearResult,
            checkedPlainDataValue
        ),
        listDevices: noBody(AdminDashboardRoutes.listDevices, isListDevicesResult),
        sendTestNotification: noBody(AdminDashboardRoutes.sendTestNotification, isSendTestNotificationResult),
        async removeDevice(input: AdminRemoveDeviceInput): Promise<AdminRemoveDeviceResult> {
            const operation = AdminDashboardRoutes.removeDevice;
            const detached = checkedPlainDataValue(`${operation.name} input`, isAdminRemoveDeviceInput, input);
            const expectedId = detached.id;
            const result = await checkedRequest(operation, isAdminRemoveDeviceResult, checkedPlainDataValue, detached);
            if (result.removed !== expectedId) throw new AdminContractViolationError(operation.name);
            return result;
        },
        purgeDevices: noBody(AdminDashboardRoutes.purgeDevices, isPurgeDevicesResult),
        listDeviceCredentials: noBody(
            AdminDashboardRoutes.listDeviceCredentials,
            isListDeviceCredentialsResult,
            checkedPlainDataValue
        ),
        async issueDeviceCredential(input: IssueDeviceCredentialInput): Promise<IssueDeviceCredentialResult> {
            const operation = AdminDashboardRoutes.issueDeviceCredential;
            const detached = checkedPlainDataValue(`${operation.name} input`, isRawIssueDeviceCredentialInput, input);
            const canonical: IssueDeviceCredentialInput = {
                name: detached.name.trim(),
                scopes: detached.scopes
            };
            return strictInput(
                operation,
                isIssueDeviceCredentialInput,
                isIssueDeviceCredentialResult,
                checkedPlainDataValue
            )(canonical);
        },
        revokeDeviceCredential: strictInput(
            AdminDashboardRoutes.revokeDeviceCredential,
            isRevokeDeviceCredentialInput,
            isRevokeDeviceCredentialResult,
            checkedPlainDataValue
        ),
        async generateVapidKeys(subject?: string): Promise<GenerateVapidKeysResult> {
            const operation = AdminDashboardRoutes.generateVapidKeys;
            const input: GenerateVapidKeysInput =
                subject === undefined ? {} : { subject: checkedWebPushSubject(operation.name, subject) };
            return checkedRequest(operation, isGenerateVapidKeysResult, checkedValue, input);
        },
        async setWebPushSubject(subject: string): Promise<WebPushMutationResult> {
            const operation = AdminDashboardRoutes.setWebPushSubject;
            const input: SetWebPushSubjectInput = {
                subject: checkedWebPushSubject(operation.name, subject)
            };
            return checkedRequest(operation, isWebPushMutationResult, checkedValue, input);
        },
        disableWebPush: noBody(AdminDashboardRoutes.disableWebPush, isWebPushMutationResult),
        setFcmServiceAccount: strictInput(
            AdminDashboardRoutes.setFcmServiceAccount,
            isSetFcmServiceAccountInput,
            isSetFcmServiceAccountResult
        ),
        clearFcmServiceAccount: noBody(AdminDashboardRoutes.clearFcmServiceAccount, isFcmMutationResult),
        async setFcmOAuthClient(input: SetFcmOAuthClientInput): Promise<SetFcmOAuthClientResult> {
            const operation = AdminDashboardRoutes.setFcmOAuthClient;
            const detached = checkedFcmOAuthClientInput(operation.name, input);
            return checkedRequest(operation, isSetFcmOAuthClientResult, checkedValue, detached);
        },
        startFirebaseSetup: emptyBody(AdminDashboardRoutes.startFirebaseSetup, isStartFirebaseSetupResult),
        async getFirebaseSetupStatus(): Promise<FirebaseSetupState> {
            const operation = AdminDashboardRoutes.getFirebaseSetupStatus;
            return checkedFirebaseSetupState(operation.name, await transport(operation.method, operation.path));
        },
        getPublicIp: noBody(AdminDashboardRoutes.getPublicIp, isPublicIpResult),
        syncCloudflareDdns: emptyBody(AdminDashboardRoutes.syncCloudflareDdns, isCloudflareDdnsSyncResult),
        activateLan: emptyBody(AdminDashboardRoutes.activateLan, isActivateLanResult),
        startZrok: emptyBody(AdminDashboardRoutes.startZrok, isZrokStartResult, checkedPlainDataValue),
        listContacts: noBody(AdminDashboardRoutes.listContacts, isContactsResult),
        queryContacts: strictInput(AdminDashboardRoutes.queryContacts, isQueryContactsInput, isContactsResult),
        contactPermissionStatus: noBody(AdminDashboardRoutes.contactPermissionStatus, isContactPermissionResult),
        requestContactPermission: noBody(AdminDashboardRoutes.requestContactPermission, isContactPermissionResult),
        getPermissions: noBody(AdminDashboardRoutes.getPermissions, isPermissionsResult),
        getPrivateApiRequirements: noBody(
            AdminDashboardRoutes.getPrivateApiRequirements,
            isPrivateApiRequirementsResult
        ),
        getPrivateApiStatus: noBody(AdminDashboardRoutes.getPrivateApiStatus, isPrivateApiStatus),
        reinjectHelper: emptyBody(AdminDashboardRoutes.reinjectHelper, isReinjectHelperResult, checkedPlainDataValue),
        getTlsStatus: noBody(AdminDashboardRoutes.getTlsStatus, isTlsRuntimeStatus, checkedPlainDataValue),
        async issueLetsEncrypt(input: IssueLetsEncryptInput): Promise<IssueLetsEncryptResult> {
            const operation = AdminDashboardRoutes.issueLetsEncrypt;
            const detached = checkedPlainDataValue(`${operation.name} input`, isRawIssueLetsEncryptInput, input);
            const canonical: IssueLetsEncryptInput = {
                email: detached.email.trim(),
                domain: detached.domain.trim(),
                staging: detached.staging
            };
            if (!isIssueLetsEncryptInput(canonical)) {
                throw new AdminContractViolationError(`${operation.name} input`);
            }
            return checkedRequest(operation, isIssueLetsEncryptResult, checkedPlainDataValue, canonical);
        },
        getFindMyKeyStatus: noBody(AdminDashboardRoutes.getFindMyKeyStatus, isFindMyKeysStatus, checkedPlainDataValue),
        importFindMyKeys: strictInput(
            AdminDashboardRoutes.importFindMyKeys,
            isImportFindMyKeysInput,
            isImportFindMyKeysResult,
            checkedPlainDataValue
        ),
        getRcsStatus: noBody(AdminDashboardRoutes.getRcsStatus, isRcsStatusResult, checkedPlainDataValue),
        getRcsPairStatus: noBody(AdminDashboardRoutes.getRcsPairStatus, isRcsPairStatusResult, checkedPlainDataValue),
        startRcsPairing: strictInput(
            AdminDashboardRoutes.startRcsPairing,
            isRcsPairStartInput,
            isRcsPairStartResult,
            checkedPlainDataValue
        ),
        unpairRcs: noBody(AdminDashboardRoutes.unpairRcs, isRcsUnpairResult, checkedPlainDataValue),
        runMessageBackupNow: noBody(
            AdminDashboardRoutes.runMessageBackupNow,
            isRunMessageBackupNowResult,
            checkedPlainDataValue
        ),
        getMessageBackupStatus: noBody(
            AdminDashboardRoutes.getMessageBackupStatus,
            isMessageBackupStatusResult,
            checkedPlainDataValue
        ),
        testMessageBackupConnection: noBody(
            AdminDashboardRoutes.testMessageBackupConnection,
            isTestMessageBackupConnectionResult,
            checkedPlainDataValue
        ),
        listWebhooks: noBody(AdminDashboardRoutes.listWebhooks, isListWebhooksResult, checkedPlainDataValue),
        queryChats: () =>
            checkedRequest(AdminDashboardRoutes.queryChats, isSchedulingChatsResult, checkedPlainDataValue, {
                with: ["participants"]
            }),
        listScheduledMessages: noBody(
            AdminDashboardRoutes.listScheduledMessages,
            isListScheduledMessagesResult,
            checkedPlainDataValue
        ),
        createScheduledMessage: strictInput(
            AdminDashboardRoutes.createScheduledMessage,
            isCreateScheduledMessageInput,
            isScheduledMessageResult,
            checkedPlainDataValue
        ),
        async updateScheduledMessage(input: UpdateScheduledMessageInput): Promise<ScheduledMessageResult> {
            const operation = AdminDashboardRoutes.updateScheduledMessage;
            const detached = checkedPlainDataValue(`${operation.name} input`, isUpdateScheduledMessageInput, input);
            const { id, ...body } = detached;
            const path = operation.path.replace(":id", encodeURIComponent(id));
            const result = checkedPlainDataValue(
                operation.name,
                isScheduledMessageResult,
                await transport(operation.method, path, body)
            );
            if (result.id !== id) throw new AdminContractViolationError(operation.name);
            return result;
        },
        createWebhook: strictInput(
            AdminDashboardRoutes.createWebhook,
            isCreateWebhookInput,
            isWebhookResult,
            checkedPlainDataValue
        ),
        async updateWebhook(input: UpdateWebhookInput): Promise<WebhookResult> {
            const operation = AdminDashboardRoutes.updateWebhook;
            const detached = checkedPlainDataValue(`${operation.name} input`, isUpdateWebhookInput, input);
            const body: Omit<UpdateWebhookInput, "id"> = {};
            if (detached.url !== undefined) body.url = detached.url;
            if (detached.events !== undefined) body.events = detached.events;
            if (detached.secret !== undefined) body.secret = detached.secret;
            const path = operation.path.replace(":id", encodeURIComponent(detached.id));
            const result = checkedPlainDataValue(
                operation.name,
                isWebhookResult,
                await transport(operation.method, path, body)
            );
            if (result.id !== detached.id) throw new AdminContractViolationError(operation.name);
            return result;
        },
        async deleteWebhook(input: DeleteWebhookInput): Promise<DeleteWebhookResult> {
            const operation = AdminDashboardRoutes.deleteWebhook;
            const detached = checkedPlainDataValue(`${operation.name} input`, isDeleteWebhookInput, input);
            const path = operation.path.replace(":id", encodeURIComponent(detached.id));
            return checkedPlainDataValue(
                operation.name,
                isDeleteWebhookResult,
                await transport(operation.method, path)
            );
        },
        async deleteScheduledMessage(input: DeleteScheduledMessageInput): Promise<DeleteScheduledMessageResult> {
            const operation = AdminDashboardRoutes.deleteScheduledMessage;
            const detached = checkedPlainDataValue(`${operation.name} input`, isDeleteScheduledMessageInput, input);
            const path = operation.path.replace(":id", encodeURIComponent(detached.id));
            return checkedPlainDataValue(
                operation.name,
                isDeleteWebhookResult,
                await transport(operation.method, path)
            );
        },
        deleteAllScheduledMessages: noBody<DeleteAllScheduledMessagesResult>(
            AdminDashboardRoutes.deleteAllScheduledMessages,
            isPurgeDevicesResult,
            checkedPlainDataValue
        ),
        reauthRcsCookies: strictInput(
            AdminDashboardRoutes.reauthRcsCookies,
            isRcsCookieInput,
            isRcsReauthCookiesResult,
            checkedPlainDataValue
        ),
        async getStatisticsSnapshot(range: StatisticsSnapshotInput["range"]): Promise<StatisticsSnapshotResult> {
            const operation = AdminDashboardRoutes.getStatisticsSnapshot;
            if (!isStatisticsRange(range)) {
                throw new AdminContractViolationError(`${operation.name} input`);
            }
            return checkedRequest(operation, value => isStatisticsSnapshotResult(value, range), checkedPlainDataValue, {
                range
            });
        },
        listAlerts: noBody(AdminDashboardRoutes.listAlerts, isListAlertsResult),
        clearAlerts: noBody(AdminDashboardRoutes.clearAlerts, isClearAlertsResult),
        markAlertsAsRead: strictInput(
            AdminDashboardRoutes.markAlertsAsRead,
            isMarkAlertsReadInput,
            isMarkAlertsReadResult
        ),
        clearLogs: noBody(AdminDashboardRoutes.clearLogs, isClearLogsResult)
    };
}

export type AdminContractClient = ReturnType<typeof createAdminContractClient>;

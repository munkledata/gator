import { CONFIG_READ_FIELDS } from "./configFields";
import type {
    ActivateLanResult,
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
    ContactPermissionResult,
    ContactsResult,
    CreateScheduledMessageInput,
    CreateWebhookInput,
    DeleteAllScheduledMessagesResult,
    DeleteScheduledMessageInput,
    DeleteScheduledMessageResult,
    DeleteWebhookInput,
    DeleteWebhookResult,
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
import { hasOnlyAcceptedConfigPatchKeys } from "./configPatchKeys";
import type { AdminCapabilityMatrixResult } from "./capabilities";
import type { RendererLogEntry } from "./shell";
import {
    hasExactOwnKeys,
    isBoolean,
    isBoundedString,
    isNonNegativeSafeInteger,
    isNumber,
    isRecord,
    isString,
    PLAIN_DATA_REJECTED,
    snapshotPlainDataGraph,
    type RuntimeGuard
} from "./guards";
import {
    AdminDashboardRoutes,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    isWebhookDeletionId,
    normalizeWebPushSubject,
    RCS_REAUTH_COOKIES_MAX_LENGTH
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

type UnknownGuard = (value: unknown) => boolean;

const OPTIONAL_CANONICAL_CONFIG_KEYS: ReadonlySet<string> = new Set([
    "proxyService",
    "startMinimized",
    "startViaTerminal",
    "useCustomCertificate",
    "facetimeCalling",
    "hideDockIcon"
]);
const REQUIRED_CONFIG_RESULT_GUARDS: Readonly<Record<string, UnknownGuard>> = Object.fromEntries(
    Object.entries(CONFIG_READ_FIELDS)
        .filter(([key]) => !OPTIONAL_CANONICAL_CONFIG_KEYS.has(key))
        .map(([key, field]) => [key, field.guard])
);
const OPTIONAL_CONFIG_RESULT_GUARDS: Readonly<Record<string, UnknownGuard>> = {
    ...Object.fromEntries(
        Object.entries(CONFIG_READ_FIELDS)
            .filter(([key]) => OPTIONAL_CANONICAL_CONFIG_KEYS.has(key))
            .map(([key, field]) => [key, field.guard])
    ),
    // A stored null proxy selection is returned as null.
    proxyService: value => value === null || isString(value)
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

const isStatisticsRange = (value: unknown): value is StatisticsSnapshotInput["range"] =>
    value === "all-time" ||
    value === "today" ||
    value === "7-days" ||
    value === "30-days" ||
    value === "180-days" ||
    value === "365-days";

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

function isScheduledMessagePathId(value: unknown): value is string {
    if (!isString(value) || value.length < 1 || value === "." || value === "..") return false;
    try {
        encodeURIComponent(value);
        return true;
    } catch {
        return false;
    }
}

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

function checkedPlainDataValue<T>(operation: string, guard: RuntimeGuard<T>, value: unknown): T {
    return checkedValue(operation, guard, value);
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
 * The daemon's Zod schemas remain authoritative for request handling and OpenAPI. The daemon also
 * checks every successful answer against its route's own output schema before sending it, which
 * packages/bbd/test/adminDashboardSchemas.test.ts proves for every dashboard route. So most methods
 * only shape their requests and return the daemon's answer. Eight still check their answers with the
 * small guards above:
 * - getConfig, getConfigSnapshot and updateConfig share their checks with parseConfigSnapshot, which
 *   also reads the config-snapshot socket event (socket events never pass the daemon's output check);
 * - getFirebaseSetupStatus uses parseFirebaseSetupState, which also reads the firebase-setup-status
 *   socket event and replaces provider error text with one fixed message;
 * - getPrivateApiStatus (its answer carries the FaceTime helper fields) and
 *   getTlsStatus and issueLetsEncrypt (built-in HTTPS) keep their guards until those features are
 *   reviewed on their own.
 */
type DashboardRoute = (typeof AdminDashboardRoutes)[keyof typeof AdminDashboardRoutes];
type ValueChecker = <T>(operation: string, guard: RuntimeGuard<T>, value: unknown) => T;

export function createAdminContractClient(transport: AdminContractTransport) {
    // The transport has already turned an error envelope into a rejection, so these calls only send
    // the request and return the daemon's data.
    const callWithoutBody = async <T>(operation: DashboardRoute, path: string = operation.path): Promise<T> =>
        (await transport(operation.method, path)) as T;
    const callWithBody = async <T>(
        operation: DashboardRoute,
        body: unknown,
        path: string = operation.path
    ): Promise<T> => (await transport(operation.method, path, body)) as T;
    /** "", "." and ".." cannot name an item in a URL ("." and ".." are resolved away), so they never get that far. */
    const itemPath = (operation: DashboardRoute, id: unknown, isSafeId: (value: unknown) => value is string) => {
        if (!isSafeId(id)) throw new AdminContractViolationError(`${operation.name} input`);
        return operation.path.replace(":id", encodeURIComponent(id));
    };
    // A cookie paste over the daemon's limit is refused here, so the RCS page shows its own message
    // instead of the daemon's validation text. Otherwise the cookies are sent exactly as given.
    const callWithCookies = async <T>(operation: DashboardRoute, input: RcsReauthCookiesInput): Promise<T> => {
        if (input.cookies.length > RCS_REAUTH_COOKIES_MAX_LENGTH) {
            throw new AdminContractViolationError(`${operation.name} input`);
        }
        return callWithBody<T>(operation, input);
    };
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
        getConfig: noBody(AdminDashboardRoutes.getConfig, isSanitizedConfigResult, checkedPlainDataValue),
        async getConfigSnapshot(): Promise<ConfigSnapshotResult> {
            const operation = AdminDashboardRoutes.getConfigSnapshot;
            return checkedConfigSnapshotResult(operation.name, await transport(operation.method, operation.path));
        },
        updateConfig: strictInput(
            AdminDashboardRoutes.updateConfig,
            isConfigPatch,
            isSanitizedConfigResult,
            checkedPlainDataValue
        ),
        getAdminHealth: () => callWithoutBody<AdminHealthResult>(AdminDashboardRoutes.getAdminHealth),
        getEnvironment: () => callWithoutBody<EnvironmentInfo>(AdminDashboardRoutes.getEnvironment),
        getCapabilityMatrix: () =>
            callWithoutBody<AdminCapabilityMatrixResult>(AdminDashboardRoutes.getCapabilityMatrix),
        getRuntimeIdentity: () => callWithoutBody<RuntimeIdentityResult>(AdminDashboardRoutes.getRuntimeIdentity),
        getAutoStartStatus: () => callWithoutBody<AutoStartRuntimeStatus>(AdminDashboardRoutes.getAutoStartStatus),
        // The Electron shell admits the two reconciles only with an exactly empty body; each call sends
        // its own fresh {}.
        reconcileAutoStart: () => callWithBody<AutoStartRuntimeStatus>(AdminDashboardRoutes.reconcileAutoStart, {}),
        getKeepAwakeStatus: () => callWithoutBody<KeepAwakeRuntimeStatus>(AdminDashboardRoutes.getKeepAwakeStatus),
        reconcileKeepAwake: () => callWithBody<KeepAwakeRuntimeStatus>(AdminDashboardRoutes.reconcileKeepAwake, {}),
        getFcmStatus: () => callWithoutBody<FcmStatus>(AdminDashboardRoutes.getFcmStatus),
        getWebPushStatus: () => callWithoutBody<WebPushStatus>(AdminDashboardRoutes.getWebPushStatus),
        getAttachmentCacheInfo: () => callWithoutBody<AttachmentCacheInfo>(AdminDashboardRoutes.getAttachmentCacheInfo),
        clearAttachmentCache: () =>
            callWithoutBody<AttachmentCacheClearResult>(AdminDashboardRoutes.clearAttachmentCache),
        listDevices: () => callWithoutBody<ListDevicesResult>(AdminDashboardRoutes.listDevices),
        sendTestNotification: () =>
            callWithoutBody<SendTestNotificationResult>(AdminDashboardRoutes.sendTestNotification),
        async removeDevice(input: AdminRemoveDeviceInput): Promise<AdminRemoveDeviceResult> {
            const operation = AdminDashboardRoutes.removeDevice;
            // The id is copied before the call and sent in a fresh body, so the answer is checked
            // against the id that was sent.
            const id = input.id;
            const result = await callWithBody<AdminRemoveDeviceResult>(operation, { id });
            if (result.removed !== id) throw new AdminContractViolationError(operation.name);
            return result;
        },
        purgeDevices: () => callWithoutBody<PurgeDevicesResult>(AdminDashboardRoutes.purgeDevices),
        listDeviceCredentials: () =>
            callWithoutBody<ListDeviceCredentialsResult>(AdminDashboardRoutes.listDeviceCredentials),
        async issueDeviceCredential(input: IssueDeviceCredentialInput): Promise<IssueDeviceCredentialResult> {
            const operation = AdminDashboardRoutes.issueDeviceCredential;
            return callWithBody<IssueDeviceCredentialResult>(operation, {
                name: input.name.trim(),
                scopes: input.scopes
            });
        },
        revokeDeviceCredential: (input: RevokeDeviceCredentialInput) =>
            callWithBody<RevokeDeviceCredentialResult>(AdminDashboardRoutes.revokeDeviceCredential, input),
        async generateVapidKeys(subject?: string): Promise<GenerateVapidKeysResult> {
            const operation = AdminDashboardRoutes.generateVapidKeys;
            const input: GenerateVapidKeysInput =
                subject === undefined ? {} : { subject: checkedWebPushSubject(operation.name, subject) };
            return callWithBody<GenerateVapidKeysResult>(operation, input);
        },
        async setWebPushSubject(subject: string): Promise<WebPushMutationResult> {
            const operation = AdminDashboardRoutes.setWebPushSubject;
            const input: SetWebPushSubjectInput = {
                subject: checkedWebPushSubject(operation.name, subject)
            };
            return callWithBody<WebPushMutationResult>(operation, input);
        },
        disableWebPush: () => callWithoutBody<WebPushMutationResult>(AdminDashboardRoutes.disableWebPush),
        setFcmServiceAccount: (input: SetFcmServiceAccountInput) =>
            callWithBody<SetFcmServiceAccountResult>(AdminDashboardRoutes.setFcmServiceAccount, input),
        clearFcmServiceAccount: () => callWithoutBody<FcmMutationResult>(AdminDashboardRoutes.clearFcmServiceAccount),
        async setFcmOAuthClient(input: SetFcmOAuthClientInput): Promise<SetFcmOAuthClientResult> {
            const operation = AdminDashboardRoutes.setFcmOAuthClient;
            const detached = checkedFcmOAuthClientInput(operation.name, input);
            return callWithBody<SetFcmOAuthClientResult>(operation, detached);
        },
        startFirebaseSetup: () => callWithBody<StartFirebaseSetupResult>(AdminDashboardRoutes.startFirebaseSetup, {}),
        async getFirebaseSetupStatus(): Promise<FirebaseSetupState> {
            const operation = AdminDashboardRoutes.getFirebaseSetupStatus;
            return checkedFirebaseSetupState(operation.name, await transport(operation.method, operation.path));
        },
        getPublicIp: () => callWithoutBody<PublicIpResult>(AdminDashboardRoutes.getPublicIp),
        syncCloudflareDdns: () => callWithBody<CloudflareDdnsSyncResult>(AdminDashboardRoutes.syncCloudflareDdns, {}),
        activateLan: () => callWithBody<ActivateLanResult>(AdminDashboardRoutes.activateLan, {}),
        startZrok: () => callWithBody<ZrokStartResult>(AdminDashboardRoutes.startZrok, {}),
        listContacts: () => callWithoutBody<ContactsResult>(AdminDashboardRoutes.listContacts),
        queryContacts: (input: QueryContactsInput) =>
            callWithBody<ContactsResult>(AdminDashboardRoutes.queryContacts, input),
        contactPermissionStatus: () =>
            callWithoutBody<ContactPermissionResult>(AdminDashboardRoutes.contactPermissionStatus),
        requestContactPermission: () =>
            callWithoutBody<ContactPermissionResult>(AdminDashboardRoutes.requestContactPermission),
        getPermissions: () => callWithoutBody<PermissionsResult>(AdminDashboardRoutes.getPermissions),
        getPrivateApiRequirements: () =>
            callWithoutBody<PrivateApiRequirementsResult>(AdminDashboardRoutes.getPrivateApiRequirements),
        getPrivateApiStatus: noBody(AdminDashboardRoutes.getPrivateApiStatus, isPrivateApiStatus),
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
        getFindMyKeyStatus: () => callWithoutBody<FindMyKeysStatus>(AdminDashboardRoutes.getFindMyKeyStatus),
        importFindMyKeys: (input: ImportFindMyKeysInput) =>
            callWithBody<ImportFindMyKeysResult>(AdminDashboardRoutes.importFindMyKeys, input),
        getRcsStatus: () => callWithoutBody<RcsStatusResult>(AdminDashboardRoutes.getRcsStatus),
        getRcsPairStatus: () => callWithoutBody<RcsPairStatusResult>(AdminDashboardRoutes.getRcsPairStatus),
        startRcsPairing: (input: RcsPairStartInput) =>
            callWithCookies<RcsPairStartResult>(AdminDashboardRoutes.startRcsPairing, input),
        unpairRcs: () => callWithoutBody<RcsUnpairResult>(AdminDashboardRoutes.unpairRcs),
        runMessageBackupNow: () => callWithoutBody<RunMessageBackupNowResult>(AdminDashboardRoutes.runMessageBackupNow),
        getMessageBackupStatus: () =>
            callWithoutBody<MessageBackupStatusResult>(AdminDashboardRoutes.getMessageBackupStatus),
        testMessageBackupConnection: () =>
            callWithoutBody<TestMessageBackupConnectionResult>(AdminDashboardRoutes.testMessageBackupConnection),
        listWebhooks: () => callWithoutBody<ListWebhooksResult>(AdminDashboardRoutes.listWebhooks),
        queryChats: () =>
            callWithBody<SchedulingChatsResult>(AdminDashboardRoutes.queryChats, { with: ["participants"] }),
        listScheduledMessages: () =>
            callWithoutBody<ListScheduledMessagesResult>(AdminDashboardRoutes.listScheduledMessages),
        createScheduledMessage: (input: CreateScheduledMessageInput) =>
            callWithBody<ScheduledMessageResult>(AdminDashboardRoutes.createScheduledMessage, input),
        async updateScheduledMessage(input: UpdateScheduledMessageInput): Promise<ScheduledMessageResult> {
            const operation = AdminDashboardRoutes.updateScheduledMessage;
            // The id is copied before the call; the body keeps the caller's key order.
            const { id, ...body } = input;
            const path = itemPath(operation, id, isScheduledMessagePathId);
            const result = await callWithBody<ScheduledMessageResult>(operation, body, path);
            if (result.id !== id) throw new AdminContractViolationError(operation.name);
            return result;
        },
        createWebhook: (input: CreateWebhookInput) =>
            callWithBody<WebhookResult>(AdminDashboardRoutes.createWebhook, input),
        async updateWebhook(input: UpdateWebhookInput): Promise<WebhookResult> {
            const operation = AdminDashboardRoutes.updateWebhook;
            const id = input.id;
            const path = itemPath(operation, id, isWebhookDeletionId);
            const body: Omit<UpdateWebhookInput, "id"> = {};
            if (input.url !== undefined) body.url = input.url;
            if (input.events !== undefined) body.events = input.events;
            if (input.secret !== undefined) body.secret = input.secret;
            const result = await callWithBody<WebhookResult>(operation, body, path);
            if (result.id !== id) throw new AdminContractViolationError(operation.name);
            return result;
        },
        async deleteWebhook(input: DeleteWebhookInput): Promise<DeleteWebhookResult> {
            const operation = AdminDashboardRoutes.deleteWebhook;
            const path = itemPath(operation, input.id, isWebhookDeletionId);
            return callWithoutBody<DeleteWebhookResult>(operation, path);
        },
        async deleteScheduledMessage(input: DeleteScheduledMessageInput): Promise<DeleteScheduledMessageResult> {
            const operation = AdminDashboardRoutes.deleteScheduledMessage;
            const path = itemPath(operation, input.id, isScheduledMessagePathId);
            return callWithoutBody<DeleteScheduledMessageResult>(operation, path);
        },
        deleteAllScheduledMessages: () =>
            callWithoutBody<DeleteAllScheduledMessagesResult>(AdminDashboardRoutes.deleteAllScheduledMessages),
        reauthRcsCookies: (input: RcsReauthCookiesInput) =>
            callWithCookies<RcsReauthCookiesResult>(AdminDashboardRoutes.reauthRcsCookies, input),
        async getStatisticsSnapshot(range: StatisticsSnapshotInput["range"]): Promise<StatisticsSnapshotResult> {
            const operation = AdminDashboardRoutes.getStatisticsSnapshot;
            if (!isStatisticsRange(range)) {
                throw new AdminContractViolationError(`${operation.name} input`);
            }
            const result = await callWithBody<StatisticsSnapshotResult>(operation, { range });
            if (result.range !== range) throw new AdminContractViolationError(operation.name);
            return result;
        },
        listAlerts: () => callWithoutBody<ListAlertsResult>(AdminDashboardRoutes.listAlerts),
        clearAlerts: () => callWithoutBody<ClearAlertsResult>(AdminDashboardRoutes.clearAlerts),
        markAlertsAsRead: (input: MarkAlertsReadInput) =>
            callWithBody<MarkAlertsReadResult>(AdminDashboardRoutes.markAlertsAsRead, input),
        clearLogs: () => callWithoutBody<ClearLogsResult>(AdminDashboardRoutes.clearLogs)
    };
}

export type AdminContractClient = ReturnType<typeof createAdminContractClient>;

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
import type { AdminCapabilityMatrixResult } from "./capabilities";
import {
    hasExactOwnKeys,
    isBoundedString,
    isNonNegativeSafeInteger,
    isRecord,
    isString,
    type RuntimeGuard
} from "./guards";
import {
    AdminDashboardRoutes,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    isWebhookDeletionId,
    RCS_REAUTH_COOKIES_MAX_LENGTH
} from "./routes";

export type AdminContractMethod = "GET" | "POST" | "PUT" | "DELETE";

export type AdminContractTransport = (method: AdminContractMethod, path: string, body?: unknown) => Promise<unknown>;

/**
 * Safe, stable UI error for a request the client refuses before sending (an item ID that cannot
 * name a URL path, or an RCS cookie paste over the daemon's limit), or for a config snapshot or
 * Firebase setup answer that fails its check below.
 */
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

/** Check one config snapshot from HTTP or the dashboard's config-snapshot event. */
export function parseConfigSnapshot(value: unknown): ConfigSnapshotResult | null {
    return isConfigSnapshotResult(value) ? value : null;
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

/**
 * Check one Firebase setup state, from HTTP or the firebase-setup-status event, and replace any
 * error text with one fixed message.
 */
export function parseFirebaseSetupState(value: unknown): FirebaseSetupState | null {
    if (isNonErrorFirebaseSetupState(value)) return value;
    if (
        isRecord(value) &&
        value.status === "error" &&
        hasExactOwnKeys(value, ["status", "error"]) &&
        isBoundedString(value.error, 512)
    ) {
        return { status: "error", error: FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE };
    }
    return null;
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

/**
 * The daemon's Zod schemas check every request, and before it sends a successful answer it checks
 * that too against the route's own output schema (packages/bbd/test/adminDashboardSchemas.test.ts
 * proves this for every dashboard route). So the methods below only shape their requests and return
 * the daemon's answer. Two still check what they get back, because the parser they use also reads a
 * socket event:
 * - getConfigSnapshot uses parseConfigSnapshot, which also reads the config-snapshot event;
 * - getFirebaseSetupStatus uses parseFirebaseSetupState, which also reads the
 *   firebase-setup-status event (the one event the daemon does not check before sending) and
 *   replaces provider error text with one fixed message.
 * The client refuses only what the daemon cannot see: an item ID that cannot name a URL path, and an
 * RCS cookie paste over the daemon's limit (so the RCS page can show its own message).
 */
type DashboardRoute = (typeof AdminDashboardRoutes)[keyof typeof AdminDashboardRoutes];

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

    return {
        async getConfigSnapshot(): Promise<ConfigSnapshotResult> {
            const operation = AdminDashboardRoutes.getConfigSnapshot;
            const snapshot = parseConfigSnapshot(await transport(operation.method, operation.path));
            if (snapshot === null) throw new AdminContractViolationError(operation.name);
            return snapshot;
        },
        updateConfig: (patch: ConfigPatch) =>
            callWithBody<SanitizedConfigResult>(AdminDashboardRoutes.updateConfig, patch),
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
        removeDevice: (input: AdminRemoveDeviceInput) =>
            callWithBody<AdminRemoveDeviceResult>(AdminDashboardRoutes.removeDevice, { id: input.id }),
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
        generateVapidKeys: (subject?: string) => {
            const input: GenerateVapidKeysInput = subject === undefined ? {} : { subject };
            return callWithBody<GenerateVapidKeysResult>(AdminDashboardRoutes.generateVapidKeys, input);
        },
        setWebPushSubject: (subject: string) => {
            const input: SetWebPushSubjectInput = { subject };
            return callWithBody<WebPushMutationResult>(AdminDashboardRoutes.setWebPushSubject, input);
        },
        disableWebPush: () => callWithoutBody<WebPushMutationResult>(AdminDashboardRoutes.disableWebPush),
        setFcmServiceAccount: (input: SetFcmServiceAccountInput) =>
            callWithBody<SetFcmServiceAccountResult>(AdminDashboardRoutes.setFcmServiceAccount, input),
        clearFcmServiceAccount: () => callWithoutBody<FcmMutationResult>(AdminDashboardRoutes.clearFcmServiceAccount),
        setFcmOAuthClient: (input: SetFcmOAuthClientInput) =>
            callWithBody<SetFcmOAuthClientResult>(AdminDashboardRoutes.setFcmOAuthClient, input),
        startFirebaseSetup: () => callWithBody<StartFirebaseSetupResult>(AdminDashboardRoutes.startFirebaseSetup, {}),
        async getFirebaseSetupStatus(): Promise<FirebaseSetupState> {
            const operation = AdminDashboardRoutes.getFirebaseSetupStatus;
            const state = parseFirebaseSetupState(await transport(operation.method, operation.path));
            if (state === null) throw new AdminContractViolationError(operation.name);
            return state;
        },
        getPublicIp: () => callWithoutBody<PublicIpResult>(AdminDashboardRoutes.getPublicIp),
        syncCloudflareDdns: () => callWithBody<CloudflareDdnsSyncResult>(AdminDashboardRoutes.syncCloudflareDdns, {}),
        activateLan: () => callWithBody<ActivateLanResult>(AdminDashboardRoutes.activateLan, {}),
        startZrok: () => callWithBody<ZrokStartResult>(AdminDashboardRoutes.startZrok, {}),
        listContacts: () => callWithoutBody<ContactsResult>(AdminDashboardRoutes.listContacts),
        contactPermissionStatus: () =>
            callWithoutBody<ContactPermissionResult>(AdminDashboardRoutes.contactPermissionStatus),
        requestContactPermission: () =>
            callWithoutBody<ContactPermissionResult>(AdminDashboardRoutes.requestContactPermission),
        getPermissions: () => callWithoutBody<PermissionsResult>(AdminDashboardRoutes.getPermissions),
        getPrivateApiRequirements: () =>
            callWithoutBody<PrivateApiRequirementsResult>(AdminDashboardRoutes.getPrivateApiRequirements),
        getPrivateApiStatus: () => callWithoutBody<PrivateApiStatus>(AdminDashboardRoutes.getPrivateApiStatus),
        getTlsStatus: () => callWithoutBody<TlsRuntimeStatus>(AdminDashboardRoutes.getTlsStatus),
        issueLetsEncrypt: (input: IssueLetsEncryptInput) =>
            callWithBody<IssueLetsEncryptResult>(AdminDashboardRoutes.issueLetsEncrypt, input),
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
            // The id goes in the path; the body keeps the caller's key order.
            const { id, ...body } = input;
            const path = itemPath(operation, id, isScheduledMessagePathId);
            return callWithBody<ScheduledMessageResult>(operation, body, path);
        },
        createWebhook: (input: CreateWebhookInput) =>
            callWithBody<WebhookResult>(AdminDashboardRoutes.createWebhook, input),
        async updateWebhook(input: UpdateWebhookInput): Promise<WebhookResult> {
            const operation = AdminDashboardRoutes.updateWebhook;
            const path = itemPath(operation, input.id, isWebhookDeletionId);
            const body: Omit<UpdateWebhookInput, "id"> = {};
            if (input.url !== undefined) body.url = input.url;
            if (input.events !== undefined) body.events = input.events;
            if (input.secret !== undefined) body.secret = input.secret;
            return callWithBody<WebhookResult>(operation, body, path);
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
        getStatisticsSnapshot: (range: StatisticsSnapshotInput["range"]) =>
            callWithBody<StatisticsSnapshotResult>(AdminDashboardRoutes.getStatisticsSnapshot, { range }),
        listAlerts: () => callWithoutBody<ListAlertsResult>(AdminDashboardRoutes.listAlerts),
        clearAlerts: () => callWithoutBody<ClearAlertsResult>(AdminDashboardRoutes.clearAlerts),
        markAlertsAsRead: (input: MarkAlertsReadInput) =>
            callWithBody<MarkAlertsReadResult>(AdminDashboardRoutes.markAlertsAsRead, input),
        clearLogs: () => callWithoutBody<ClearLogsResult>(AdminDashboardRoutes.clearLogs)
    };
}

export type AdminContractClient = ReturnType<typeof createAdminContractClient>;

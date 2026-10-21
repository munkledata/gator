import assert from "node:assert/strict";
import test from "node:test";
import { STATS_RANGES } from "@bluebubbles/protocol";
import {
    ACCEPTED_CONFIG_PATCH_KEYS,
    ACTIVATE_LAN_SUCCESS_FIXTURE,
    type AcceptedConfigPatchKey,
    ActivateLanResultSchema,
    ATTACHMENT_CACHE_CLEAR_FIXTURE,
    ATTACHMENT_CACHE_INFO_FIXTURE,
    AttachmentCacheClearResultSchema,
    AttachmentCacheInfoSchema,
    AUTO_START_RUNTIME_STATES,
    AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE,
    AutoStartRuntimeStatusSchema,
    ADMIN_CAPABILITY_MATRIX_FIXTURE,
    ADMIN_CONTRACT_ERROR_FIXTURE,
    ADMIN_ALERT_FIXTURE,
    AdminAlertSchema,
    AdminDashboardEvents,
    type AdminDashboardEventName,
    AdminDashboardOperations,
    AdminRemoveDeviceInputSchema,
    AdminRemoveDeviceResultSchema,
    AdminContractErrorFixtureSchema,
    AdminContractViolationError,
    CLEAR_ALERTS_SUCCESS_FIXTURE,
    CLEAR_LOGS_SUCCESS_FIXTURE,
    ClearLogsResultSchema,
    CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE,
    CloudflareDdnsSyncResultSchema,
    CONFIG_PATCH_KEY_FAMILIES,
    type ConfigPatch,
    CONTACTS_SUCCESS_FIXTURE,
    CONTACT_PERMISSION_SUCCESS_FIXTURE,
    ContactSchema,
    CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    CREATE_WEBHOOK_INPUT_FIXTURE,
    CreateScheduledMessageInputSchema,
    CreateWebhookInputSchema,
    DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE,
    DELETE_WEBHOOK_SUCCESS_FIXTURE,
    DeleteAllScheduledMessagesInputSchema,
    DeleteAllScheduledMessagesResultSchema,
    DeleteScheduledMessageInputSchema,
    DeleteScheduledMessageResultSchema,
    DeleteWebhookInputSchema,
    DeleteWebhookResultSchema,
    DEVICE_SUMMARY_FIXTURE,
    DeviceSummarySchema,
    ENVIRONMENT_INFO_FIXTURE,
    EnvironmentInfoSchema,
    GENERATE_VAPID_KEYS_SUCCESS_FIXTURE,
    GetConfigInputSchema,
    FIREBASE_SETUP_IDLE_FIXTURE,
    FCM_MUTATION_SUCCESS_FIXTURE,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    FCM_STATUS_CONFIGURED_FIXTURE,
    FCM_STATUS_DISABLED_RETAINED_FIXTURE,
    FcmStatusSchema,
    FIND_MY_KEYS_IMPORT_FIXTURE,
    FIND_MY_KEYS_STATUS_FIXTURE,
    ImportFindMyKeysInputSchema,
    ImportFindMyKeysResultSchema,
    ISSUE_LETSENCRYPT_SUCCESS_FIXTURE,
    IssueLetsEncryptInputSchema,
    IssueLetsEncryptResultSchema,
    KEEP_AWAKE_RUNTIME_STATES,
    KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE,
    KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE,
    KeepAwakeRuntimeStatusSchema,
    isCanonicalBase64,
    isAcceptedConfigPatchKey,
    isPublicHttpsUrl,
    isWebhookDeletionId,
    FindMyKeysStatusSchema,
    GenerateVapidKeysInputSchema,
    GenerateVapidKeysResultSchema,
    hasOnlyAcceptedConfigPatchKeys,
    LIST_DEVICES_SUCCESS_FIXTURE,
    LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    LIST_WEBHOOKS_SUCCESS_FIXTURE,
    ListScheduledMessagesInputSchema,
    ListScheduledMessagesResultSchema,
    ListWebhooksInputSchema,
    ListWebhooksResultSchema,
    ListDevicesResultSchema,
    ListAlertsResultSchema,
    LIST_ALERTS_SUCCESS_FIXTURE,
    MARK_ALERTS_READ_SUCCESS_FIXTURE,
    MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE,
    MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE,
    MESSAGE_BACKUP_STATUS_FIXTURE,
    MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE,
    MessageBackupEmptyInputSchema,
    MessageBackupRunSchema,
    MessageBackupStatusResultSchema,
    PURGE_DEVICES_SUCCESS_FIXTURE,
    PERMISSIONS_SUCCESS_FIXTURE,
    PUBLIC_IP_SUCCESS_FIXTURE,
    PUBLIC_IP_UNAVAILABLE_FIXTURE,
    PublicIpResultSchema,
    QUERY_CHATS_INPUT_FIXTURE,
    QUERY_CHATS_RESULT_FIXTURE,
    QueryChatsInputSchema,
    QueryChatsResultSchema,
    PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    REINJECT_HELPER_SUCCESS_FIXTURE,
    REINJECT_HELPER_UNAVAILABLE_FIXTURE,
    RCS_PAIRING_FAILURE_MESSAGE,
    RCS_PAIR_START_FIXTURE,
    RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE,
    RCS_PAIR_STATUS_DISABLED_FIXTURE,
    RCS_PAIR_STATUS_FAILED_FIXTURE,
    RCS_PAIR_STATUS_UNREACHABLE_FIXTURE,
    RCS_STATUS_DISABLED_FIXTURE,
    RCS_STATUS_LAUNCH_FAILED_FIXTURE,
    RCS_STATUS_LAUNCH_FAILED_MESSAGE,
    RCS_STATUS_RUNNING_FIXTURE,
    RCS_STATUS_STARTING_FIXTURE,
    RCS_STATUS_UNAVAILABLE_FIXTURE,
    RCS_STATUS_UNREACHABLE_FIXTURE,
    RCS_STATUS_UNREACHABLE_MESSAGE,
    RCS_REAUTH_COOKIES_APPLIED_FIXTURE,
    RCS_REAUTH_COOKIES_MAX_LENGTH,
    RCS_REAUTH_COOKIES_STAGED_FIXTURE,
    RCS_REAUTH_MESSAGE_MAX_LENGTH,
    RCS_UNPAIR_SUCCESS_FIXTURE,
    RcsPairStartInputSchema,
    RcsPairStartResultSchema,
    RcsPairStatusInputSchema,
    RcsPairStatusResultSchema,
    RcsReauthCookiesInputSchema,
    RcsReauthCookiesResultSchema,
    RcsStatusInputSchema,
    RcsStatusResultSchema,
    RcsUnpairInputSchema,
    RcsUnpairResultSchema,
    RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH,
    RUNTIME_IDENTITY_DETECTED_FIXTURE,
    RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH,
    RuntimeIdentityResultSchema,
    RunMessageBackupNowResultSchema,
    SANITIZED_CONFIG_FIXTURE,
    SCHEDULED_MESSAGE_FIXTURE,
    ScheduledMessageScheduleInputSchema,
    ScheduledMessageResultSchema,
    SchedulingChatsResultSchema,
    SanitizedConfigResultSchema,
    SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
    SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE,
    SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE,
    SET_FCM_SERVICE_ACCOUNT_SUCCESS_FIXTURE,
    START_FIREBASE_SETUP_SUCCESS_FIXTURE,
    START_ZROK_READY_FIXTURE,
    STATISTICS_SNAPSHOT_FIXTURE,
    StatisticsSnapshotInputSchema,
    StatisticsSnapshotResultSchema,
    TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
    TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
    PermissionsResultSchema,
    PrivateApiRequirementsResultSchema,
    PrivateApiStatusSchema,
    ReinjectHelperResultSchema,
    ReconcileAutoStartInputSchema,
    ReconcileKeepAwakeInputSchema,
    SendTestNotificationResultSchema,
    SetWebPushSubjectInputSchema,
    SetFcmOAuthClientInputSchema,
    SetFcmServiceAccountInputSchema,
    StartFirebaseSetupResultSchema,
    TestMessageBackupConnectionResultSchema,
    ZrokStartResultSchema,
    TlsRuntimeStatusSchema,
    UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    UPDATE_CONFIG_INPUT_FIXTURE,
    UPDATE_WEBHOOK_INPUT_FIXTURE,
    UPDATED_SCHEDULED_MESSAGE_FIXTURE,
    UPDATED_WEBHOOK_FIXTURE,
    UpdateScheduledMessageInputSchema,
    UpdateConfigInputSchema,
    UpdateWebhookInputSchema,
    WEBHOOK_FIXTURE,
    WebhookResultSchema,
    WEBPUSH_MUTATION_SUCCESS_FIXTURE,
    WEBPUSH_STATUS_CONFIGURED_FIXTURE,
    WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE,
    WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE,
    WebPushStatusSchema,
    WebPushMutationResultSchema,
    createAdminContractClient,
    parseFirebaseSetupState,
    type QueryContactsInput
} from "../src/index";
import { AdminDashboardRoutes } from "../src/routes";

type OperationRoute = { method: string; path: string };

const retiredConfigValues = {
    computerId: "PRIVATE_LEGACY_COMPUTER_CANARY",
    computer_id: "PRIVATE_LEGACY_COMPUTER_ALIAS_CANARY",
    detectedImessage: "PRIVATE_LEGACY_ACCOUNT_CANARY",
    detected_imessage: "PRIVATE_LEGACY_ACCOUNT_ALIAS_CANARY",
    zrokReserveTunnel: true,
    zrok_reserve_tunnel: false,
    zrokReservedName: "PRIVATE_LEGACY_ZROK_NAME_CANARY",
    zrok_reserved_name: "PRIVATE_LEGACY_ZROK_NAME_ALIAS_CANARY",
    zrokToken: "PRIVATE_LEGACY_ZROK_TOKEN_CANARY",
    zrok_token: "PRIVATE_LEGACY_ZROK_TOKEN_ALIAS_CANARY",
    autoLockMac: true,
    auto_lock_mac: false
} as const;
type RetiredConfigKey = keyof typeof retiredConfigValues;
const retiredConfigKeys = Object.keys(retiredConfigValues) as RetiredConfigKey[];
const retiredConfigPatchKeysAreAbsent: readonly Exclude<RetiredConfigKey, keyof ConfigPatch>[] = retiredConfigKeys;

const nonResultConfigPatchKeys = [
    "config_schema_version",
    "setup_state",
    "password",
    "cloudflareDdnsApiToken",
    "cloudflare_ddns_api_token",
    "messageBackupSmbPassword",
    "message_backup_smb_password"
] as const satisfies readonly (keyof ConfigPatch)[];

const runtimeOnlyConfigPatchKeys = ["enableZrok", "enable_zrok"] as const;
const unadvertisedRuntimeOnlyConfigPatchKeys: readonly Exclude<
    (typeof runtimeOnlyConfigPatchKeys)[number],
    keyof ConfigPatch
>[] = runtimeOnlyConfigPatchKeys;

type ConfigPatchTypeMissingFromTable = Exclude<keyof ConfigPatch, AcceptedConfigPatchKey>;
const configPatchTypeIsCoveredByTable: [ConfigPatchTypeMissingFromTable] extends [never] ? true : false = true;

const operationKey = (operation: OperationRoute): string => `${operation.method} ${operation.path}`;

const expectedCall = (operation: OperationRoute, body?: unknown): { method: string; path: string; body?: unknown } => ({
    method: operation.method,
    path: operation.path,
    ...(body === undefined ? {} : { body })
});

/**
 * What one transport call puts on the wire. Both real transports send `JSON.stringify(body ?? {})`,
 * so the argument count and the body's JSON text decide the request bytes. Unlike a deep
 * comparison, the JSON text also pins key order.
 */
type WireCall = { method: string; path: string; arity: number; json?: string };

const wireCall = (call: { method: string; path: string; body?: unknown }): WireCall => ({
    method: call.method,
    path: call.path,
    arity: "body" in call ? 3 : 2,
    ...("body" in call ? { json: JSON.stringify(call.body) } : {})
});

/** Mirror the browser client's deliberately prototype-free record snapshots in trusted fixtures. */
function detachedFixture(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(detachedFixture);
    if (value === null || typeof value !== "object") return value;

    const detached = Object.create(null) as Record<string, unknown>;
    for (const [key, child] of Object.entries(value)) detached[key] = detachedFixture(child);
    return detached;
}

function assertDetachedEqual(actual: unknown, expected: unknown, message?: string): void {
    assert.deepEqual(actual, detachedFixture(expected), message);
}

/** Compare transport-call data while allowing its validated body records to have null prototypes. */
function assertPlainDataEqual(actual: unknown, expected: unknown, message?: string): void {
    assert.deepEqual(structuredClone(actual), structuredClone(expected), message);
}

test("public HTTPS policy is browser-safe, length-agnostic, and preserves WHATWG URL semantics", () => {
    const accepted = [
        "https://example.com/path",
        "https://@example.com/path",
        "https://:@example.com/path",
        " https://EXAMPLE.com:443/path?query=value#fragment ",
        "\nhttps://example.com/path\t",
        "https://exa\tmple.com/path",
        "https://local/path",
        "https://local./path",
        "https://other-single-label/path",
        "https://host_name/path",
        "https://bücher.example/path",
        "https://xn--bcher-kva.example/path",
        "https://example.com.../path",
        "https://0x08080808/path",
        "https://[2606:4700:4700::1111]:8443/path?query=value#fragment",
        `https://example.com/${"x".repeat(16_384)}`
    ];
    for (const value of accepted) assert.equal(isPublicHttpsUrl(value), true, value);

    const rejected = [
        "",
        "not a URL",
        "http://example.com/path",
        "file:///tmp/private",
        "https://user@example.com/path",
        "https://:password@example.com/path",
        "https://user:password@example.com/path",
        "https://localhost/path",
        "https://localhost./path",
        "https://service.localhost/path",
        "https://service.local/path",
        "https://2130706433/path",
        "https://0177.0.0.1/path",
        "https://[::1]/path",
        "https://[4000::1]/path",
        "https://exa\0mple.com/path"
    ];
    for (const value of rejected) assert.equal(isPublicHttpsUrl(value), false, value);

    const raw = " \nhttps://@EXAMPLE.com...:443/a%2Fb?value=%7E#fragment\t ";
    const serialized = new URL(raw).href;
    assert.notEqual(raw, serialized, "the raw input and WHATWG serialization deliberately differ");
    assert.equal(isPublicHttpsUrl(raw), true);
    assert.equal(isPublicHttpsUrl(serialized), true);

    let coercionReads = 0;
    const hostileTarget = Object.defineProperties(
        {},
        {
            [Symbol.toPrimitive]: {
                get() {
                    coercionReads += 1;
                    throw new Error("PRIVATE_PUBLIC_HTTPS_COERCION_CANARY");
                }
            },
            toString: {
                get() {
                    coercionReads += 1;
                    throw new Error("PRIVATE_PUBLIC_HTTPS_TOSTRING_CANARY");
                }
            }
        }
    );
    const hostile = new Proxy(hostileTarget, {
        get() {
            coercionReads += 1;
            throw new Error("PRIVATE_PUBLIC_HTTPS_PROXY_CANARY");
        }
    });
    for (const value of [undefined, null, false, 42, 42n, Symbol("url"), new String("https://example.com"), hostile]) {
        assert.equal(isPublicHttpsUrl(value), false);
    }
    assert.equal(coercionReads, 0, "non-string inputs are rejected without evaluating accessors or coercion hooks");
});

test("Message Backup contracts are bounded, relational, detached, and non-reflective", async () => {
    assert.deepEqual(MessageBackupEmptyInputSchema.parse({}), {});
    assert.equal(MessageBackupEmptyInputSchema.safeParse({ privateCanary: true }).success, false);
    assert.deepEqual(
        MessageBackupRunSchema.parse(MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE),
        MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        RunMessageBackupNowResultSchema.parse(MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE),
        MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE
    );
    assert.deepEqual(
        MessageBackupStatusResultSchema.parse(MESSAGE_BACKUP_STATUS_FIXTURE),
        MESSAGE_BACKUP_STATUS_FIXTURE
    );
    assert.deepEqual(
        TestMessageBackupConnectionResultSchema.parse(MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE),
        MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
    );

    const maximumTimestamp = 8_640_000_000_000_000;
    const maximumCounter = Number.MAX_SAFE_INTEGER;
    const maximumRun = {
        ...MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE,
        id: "r".repeat(256),
        startedAt: maximumTimestamp,
        finishedAt: maximumTimestamp,
        error: "e".repeat(4_096),
        chatsExported: maximumCounter,
        attachmentsCopied: maximumCounter,
        bytesCopied: maximumCounter,
        snapshotName: "s".repeat(4_096)
    };
    assert.equal(MessageBackupRunSchema.safeParse(maximumRun).success, true);
    for (const run of [
        { ...maximumRun, id: " " },
        { ...maximumRun, id: "r".repeat(257) },
        { ...maximumRun, startedAt: maximumTimestamp + 1 },
        { ...maximumRun, finishedAt: maximumTimestamp + 1 },
        { ...maximumRun, error: "e".repeat(4_097) },
        { ...maximumRun, chatsExported: Number.MAX_SAFE_INTEGER + 1 },
        { ...maximumRun, snapshotName: "s".repeat(4_097) },
        { ...maximumRun, privateCanary: true }
    ]) {
        assert.equal(MessageBackupRunSchema.safeParse(run).success, false);
    }
    assert.equal(
        MessageBackupRunSchema.safeParse({
            id: "failed-without-terminal-fields",
            trigger: "scheduled",
            status: "failed",
            startedAt: 10
        }).success,
        true,
        "terminal fields remain optional"
    );
    assert.equal(
        MessageBackupRunSchema.safeParse({
            ...MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE,
            finishedAt: MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE.startedAt - 1
        }).success,
        true,
        "the compatibility contract does not invent finishedAt ordering"
    );

    for (const result of [
        { started: true, alreadyRunning: false },
        MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE,
        { started: false, alreadyRunning: false },
        { started: false, alreadyRunning: true },
        { started: false, alreadyRunning: true, busy: "backup", runId: "existing-run" },
        { started: false, alreadyRunning: false, busy: "backup", runId: "existing-run" },
        { started: false, alreadyRunning: false, busy: "connection-test" }
    ]) {
        assert.equal(RunMessageBackupNowResultSchema.safeParse(result).success, true);
    }
    for (const result of [
        { started: true, alreadyRunning: true },
        { started: true, alreadyRunning: false, busy: "backup" },
        { started: false, alreadyRunning: true, busy: "connection-test" },
        { started: false, alreadyRunning: false, busy: "connection-test", runId: "wrong-owner" },
        { started: false, alreadyRunning: false, runId: "orphan-run" },
        { ...MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE, runId: "r".repeat(257) },
        { ...MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE, privateCanary: true }
    ]) {
        assert.equal(RunMessageBackupNowResultSchema.safeParse(result).success, false);
    }

    assert.equal(
        MessageBackupStatusResultSchema.safeParse({
            ...MESSAGE_BACKUP_STATUS_FIXTURE,
            running: true,
            runId: null
        }).success,
        true,
        "running is observable before the durable run id is available"
    );
    for (const status of [
        { ...MESSAGE_BACKUP_STATUS_FIXTURE, running: true, testing: true },
        { ...MESSAGE_BACKUP_STATUS_FIXTURE, runId: "orphan-run" },
        { ...MESSAGE_BACKUP_STATUS_FIXTURE, nextDueAt: maximumTimestamp + 1 },
        { ...MESSAGE_BACKUP_STATUS_FIXTURE, runs: Array.from({ length: 11 }, () => maximumRun) },
        { ...MESSAGE_BACKUP_STATUS_FIXTURE, privateCanary: true }
    ]) {
        assert.equal(MessageBackupStatusResultSchema.safeParse(status).success, false);
    }
    assert.equal(
        MessageBackupStatusResultSchema.safeParse({
            ...MESSAGE_BACKUP_STATUS_FIXTURE,
            runs: Array.from({ length: 10 }, (_, index) => ({ ...maximumRun, id: `run-${index}` }))
        }).success,
        true
    );
    assert.equal(
        TestMessageBackupConnectionResultSchema.safeParse({
            ok: true,
            root: "r".repeat(4_096)
        }).success,
        true
    );
    for (const result of [
        { ok: true, root: " " },
        { ok: true, root: "r".repeat(4_097) },
        { ok: false, root: "/Volumes/Private" },
        { ...MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE, privateCanary: true }
    ]) {
        assert.equal(TestMessageBackupConnectionResultSchema.safeParse(result).success, false);
    }

    const rawStatus = {
        ...MESSAGE_BACKUP_STATUS_FIXTURE,
        runs: MESSAGE_BACKUP_STATUS_FIXTURE.runs.map(run => ({ ...run }))
    };
    const calls: unknown[][] = [];
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        const [, path] = args;
        if (path === AdminDashboardRoutes.runMessageBackupNow.path) {
            return MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE;
        }
        if (path === AdminDashboardRoutes.getMessageBackupStatus.path) return rawStatus;
        if (path === AdminDashboardRoutes.testMessageBackupConnection.path) {
            return MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE;
        }
        throw new Error("unexpected Message Backup route");
    });
    assert.equal(client.runMessageBackupNow.length, 0);
    assert.equal(client.getMessageBackupStatus.length, 0);
    assert.equal(client.testMessageBackupConnection.length, 0);
    const runResult = await client.runMessageBackupNow();
    const statusResult = await client.getMessageBackupStatus();
    const connectionResult = await client.testMessageBackupConnection();
    assertDetachedEqual(runResult, MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE);
    assertDetachedEqual(statusResult, MESSAGE_BACKUP_STATUS_FIXTURE);
    assertDetachedEqual(connectionResult, MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE);
    assert.deepEqual(calls, [
        [AdminDashboardRoutes.runMessageBackupNow.method, AdminDashboardRoutes.runMessageBackupNow.path],
        [AdminDashboardRoutes.getMessageBackupStatus.method, AdminDashboardRoutes.getMessageBackupStatus.path],
        [AdminDashboardRoutes.testMessageBackupConnection.method, AdminDashboardRoutes.testMessageBackupConnection.path]
    ]);
    assert.notEqual(statusResult, rawStatus);
    assert.notEqual(statusResult.runs, rawStatus.runs);
    assert.notEqual(statusResult.runs[0], rawStatus.runs[0]);

    let getterReads = 0;
    const accessor = Object.defineProperty({}, "running", {
        enumerable: true,
        get() {
            getterReads += 1;
            throw new Error("PRIVATE_MESSAGE_BACKUP_ACCESSOR_CANARY");
        }
    });
    const proxy = new Proxy(
        { ...MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE },
        {
            getPrototypeOf() {
                throw new Error("PRIVATE_MESSAGE_BACKUP_PROXY_CANARY");
            }
        }
    );
    const customPrototype = Object.assign(
        Object.create({ privateCanary: true }),
        MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
    );
    const symbol = { ...MESSAGE_BACKUP_STATUS_FIXTURE, [Symbol("PRIVATE_MESSAGE_BACKUP_SYMBOL")]: true };
    const nonEnumerable = { ...MESSAGE_BACKUP_STATUS_FIXTURE };
    Object.defineProperty(nonEnumerable, "privateCanary", { value: true, enumerable: false });
    for (const [operation, read, hostile] of [
        [
            AdminDashboardRoutes.getMessageBackupStatus.name,
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.getMessageBackupStatus(),
            accessor
        ],
        [
            AdminDashboardRoutes.runMessageBackupNow.name,
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.runMessageBackupNow(),
            proxy
        ],
        [
            AdminDashboardRoutes.testMessageBackupConnection.name,
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.testMessageBackupConnection(),
            customPrototype
        ],
        [
            AdminDashboardRoutes.getMessageBackupStatus.name,
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.getMessageBackupStatus(),
            symbol
        ],
        [
            AdminDashboardRoutes.getMessageBackupStatus.name,
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.getMessageBackupStatus(),
            nonEnumerable
        ]
    ] as const) {
        const error = await read(createAdminContractClient(async () => hostile)).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, operation);
        assert.equal(error.message, `The server returned an invalid response for ${operation}`);
    }
    assert.equal(getterReads, 0, "hostile Message Backup outputs are rejected without evaluation");
});

test("canonical dashboard fixtures are generated through their strict schemas", () => {
    assert.deepEqual(AttachmentCacheInfoSchema.parse(ATTACHMENT_CACHE_INFO_FIXTURE), ATTACHMENT_CACHE_INFO_FIXTURE);
    assert.deepEqual(
        AttachmentCacheClearResultSchema.parse(ATTACHMENT_CACHE_CLEAR_FIXTURE),
        ATTACHMENT_CACHE_CLEAR_FIXTURE
    );
    assert.deepEqual(EnvironmentInfoSchema.parse(ENVIRONMENT_INFO_FIXTURE), ENVIRONMENT_INFO_FIXTURE);
    assert.deepEqual(
        RuntimeIdentityResultSchema.parse(RUNTIME_IDENTITY_DETECTED_FIXTURE),
        RUNTIME_IDENTITY_DETECTED_FIXTURE
    );
    assert.deepEqual(
        AutoStartRuntimeStatusSchema.parse(AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE),
        AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE
    );
    assert.deepEqual(FcmStatusSchema.parse(FCM_STATUS_CONFIGURED_FIXTURE), FCM_STATUS_CONFIGURED_FIXTURE);
    assert.deepEqual(FcmStatusSchema.parse(FCM_STATUS_DISABLED_RETAINED_FIXTURE), FCM_STATUS_DISABLED_RETAINED_FIXTURE);
    assert.deepEqual(WebPushStatusSchema.parse(WEBPUSH_STATUS_CONFIGURED_FIXTURE), WEBPUSH_STATUS_CONFIGURED_FIXTURE);
    assert.deepEqual(
        WebPushStatusSchema.parse(WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE),
        WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE
    );
    assert.deepEqual(
        WebPushStatusSchema.parse(WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE),
        WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE
    );
    assert.deepEqual(ListDevicesResultSchema.parse(LIST_DEVICES_SUCCESS_FIXTURE), LIST_DEVICES_SUCCESS_FIXTURE);
    assert.deepEqual(ContactSchema.parse(CONTACTS_SUCCESS_FIXTURE.contacts[0]), CONTACTS_SUCCESS_FIXTURE.contacts[0]);
    assert.deepEqual(AdminAlertSchema.parse(ADMIN_ALERT_FIXTURE), ADMIN_ALERT_FIXTURE);
    assert.deepEqual(ListAlertsResultSchema.parse(LIST_ALERTS_SUCCESS_FIXTURE), LIST_ALERTS_SUCCESS_FIXTURE);
    assert.deepEqual(ClearLogsResultSchema.parse(CLEAR_LOGS_SUCCESS_FIXTURE), CLEAR_LOGS_SUCCESS_FIXTURE);
    assert.deepEqual(PermissionsResultSchema.parse(PERMISSIONS_SUCCESS_FIXTURE), PERMISSIONS_SUCCESS_FIXTURE);
    assert.deepEqual(
        PrivateApiRequirementsResultSchema.parse(PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE),
        PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        PrivateApiStatusSchema.parse(PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE),
        PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE
    );
    assert.deepEqual(
        ReinjectHelperResultSchema.parse(REINJECT_HELPER_SUCCESS_FIXTURE),
        REINJECT_HELPER_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        ReinjectHelperResultSchema.parse(REINJECT_HELPER_UNAVAILABLE_FIXTURE),
        REINJECT_HELPER_UNAVAILABLE_FIXTURE
    );
    assert.deepEqual(
        RcsReauthCookiesResultSchema.parse(RCS_REAUTH_COOKIES_APPLIED_FIXTURE),
        RCS_REAUTH_COOKIES_APPLIED_FIXTURE
    );
    assert.deepEqual(
        RcsReauthCookiesResultSchema.parse(RCS_REAUTH_COOKIES_STAGED_FIXTURE),
        RCS_REAUTH_COOKIES_STAGED_FIXTURE
    );
    assert.deepEqual(RcsUnpairResultSchema.parse(RCS_UNPAIR_SUCCESS_FIXTURE), RCS_UNPAIR_SUCCESS_FIXTURE);
    assert.deepEqual(DeleteWebhookResultSchema.parse(DELETE_WEBHOOK_SUCCESS_FIXTURE), DELETE_WEBHOOK_SUCCESS_FIXTURE);
    for (const fixture of [
        RCS_PAIR_STATUS_DISABLED_FIXTURE,
        RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE,
        RCS_PAIR_STATUS_FAILED_FIXTURE,
        RCS_PAIR_STATUS_UNREACHABLE_FIXTURE
    ]) {
        assert.deepEqual(RcsPairStatusResultSchema.parse(fixture), fixture);
    }
    assert.deepEqual(RcsPairStartResultSchema.parse(RCS_PAIR_START_FIXTURE), RCS_PAIR_START_FIXTURE);
    assert.deepEqual(
        TlsRuntimeStatusSchema.parse(TLS_RUNTIME_STATUS_FALLBACK_FIXTURE),
        TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
    );
    assert.deepEqual(
        TlsRuntimeStatusSchema.parse(TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE),
        TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE
    );
    assert.deepEqual(
        IssueLetsEncryptResultSchema.parse(ISSUE_LETSENCRYPT_SUCCESS_FIXTURE),
        ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
    );
    assert.deepEqual(FindMyKeysStatusSchema.parse(FIND_MY_KEYS_STATUS_FIXTURE), FIND_MY_KEYS_STATUS_FIXTURE);
    assert.deepEqual(ImportFindMyKeysResultSchema.parse(FIND_MY_KEYS_IMPORT_FIXTURE), FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.deepEqual(
        SendTestNotificationResultSchema.parse(SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE),
        SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        SendTestNotificationResultSchema.parse(SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE),
        SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE
    );
    assert.deepEqual(PublicIpResultSchema.parse(PUBLIC_IP_SUCCESS_FIXTURE), PUBLIC_IP_SUCCESS_FIXTURE);
    assert.deepEqual(PublicIpResultSchema.parse(PUBLIC_IP_UNAVAILABLE_FIXTURE), PUBLIC_IP_UNAVAILABLE_FIXTURE);
    assert.deepEqual(
        CloudflareDdnsSyncResultSchema.parse(CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE),
        CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE
    );
    assert.deepEqual(ActivateLanResultSchema.parse(ACTIVATE_LAN_SUCCESS_FIXTURE), ACTIVATE_LAN_SUCCESS_FIXTURE);
    assert.deepEqual(AdminContractErrorFixtureSchema.parse(ADMIN_CONTRACT_ERROR_FIXTURE), ADMIN_CONTRACT_ERROR_FIXTURE);
    assert.deepEqual(
        GenerateVapidKeysResultSchema.parse(GENERATE_VAPID_KEYS_SUCCESS_FIXTURE),
        GENERATE_VAPID_KEYS_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        WebPushMutationResultSchema.parse(WEBPUSH_MUTATION_SUCCESS_FIXTURE),
        WEBPUSH_MUTATION_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        SetFcmServiceAccountInputSchema.parse({
            projectId: "example-firebase-project",
            clientEmail: "firebase@example.test",
            privateKey: "PRIVATE_INPUT_ONLY"
        }),
        {
            projectId: "example-firebase-project",
            clientEmail: "firebase@example.test",
            privateKey: "PRIVATE_INPUT_ONLY"
        }
    );
    assert.deepEqual(FCM_MUTATION_SUCCESS_FIXTURE, { success: true });
    assert.deepEqual(SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE, { success: true, configured: true });
    assert.deepEqual(FIREBASE_SETUP_IDLE_FIXTURE, { status: "idle" });
    assert.deepEqual(
        StartFirebaseSetupResultSchema.parse(START_FIREBASE_SETUP_SUCCESS_FIXTURE),
        START_FIREBASE_SETUP_SUCCESS_FIXTURE
    );
    assert.deepEqual(ZrokStartResultSchema.parse(START_ZROK_READY_FIXTURE), START_ZROK_READY_FIXTURE);
    assert.deepEqual(StatisticsSnapshotResultSchema.parse(STATISTICS_SNAPSHOT_FIXTURE), STATISTICS_SNAPSHOT_FIXTURE);
    assert.deepEqual(SanitizedConfigResultSchema.parse(SANITIZED_CONFIG_FIXTURE), SANITIZED_CONFIG_FIXTURE);
    assert.deepEqual(UpdateConfigInputSchema.parse(UPDATE_CONFIG_INPUT_FIXTURE), UPDATE_CONFIG_INPUT_FIXTURE);
});

test("reviewed dashboard routes include config, status, device, helper, TLS, Find My, and RCS controls", () => {
    const operations = AdminDashboardOperations as Record<string, { name: string; method: string; path: string }>;
    assert.deepEqual(
        [
            operations["getConfig"],
            operations["getConfigSnapshot"],
            operations["updateConfig"],
            operations["getAdminHealth"],
            operations["getEnvironment"],
            operations["getCapabilityMatrix"],
            operations["getRuntimeIdentity"],
            operations["getAutoStartStatus"],
            operations["reconcileAutoStart"],
            operations["getKeepAwakeStatus"],
            operations["reconcileKeepAwake"],
            operations["getFcmStatus"],
            operations["getWebPushStatus"],
            operations["getAttachmentCacheInfo"],
            operations["clearAttachmentCache"],
            operations["removeDevice"],
            operations["listDeviceCredentials"],
            operations["issueDeviceCredential"],
            operations["revokeDeviceCredential"],
            operations["setFcmServiceAccount"],
            operations["clearFcmServiceAccount"],
            operations["setFcmOAuthClient"],
            operations["startFirebaseSetup"],
            operations["getFirebaseSetupStatus"],
            operations["getPublicIp"],
            operations["syncCloudflareDdns"],
            operations["activateLan"],
            operations["startZrok"],
            operations["reinjectHelper"],
            operations["getTlsStatus"],
            operations["issueLetsEncrypt"],
            operations["getFindMyKeyStatus"],
            operations["importFindMyKeys"],
            operations["getRcsStatus"],
            operations["getRcsPairStatus"],
            operations["startRcsPairing"],
            operations["unpairRcs"],
            operations["reauthRcsCookies"],
            operations["runMessageBackupNow"],
            operations["getMessageBackupStatus"],
            operations["testMessageBackupConnection"],
            operations["listWebhooks"],
            operations["createWebhook"],
            operations["updateWebhook"],
            operations["deleteWebhook"],
            operations["queryChats"],
            operations["listScheduledMessages"],
            operations["createScheduledMessage"],
            operations["updateScheduledMessage"],
            operations["deleteScheduledMessage"],
            operations["deleteAllScheduledMessages"],
            operations["getStatisticsSnapshot"]
        ].map(
            operation =>
                operation && {
                    name: operation.name,
                    method: operation.method,
                    path: operation.path
                }
        ),
        [
            {
                name: "get-config",
                method: "GET",
                path: "/api/v1/config"
            },
            {
                name: "get-config-snapshot",
                method: "GET",
                path: "/api/v1/config/snapshot"
            },
            {
                name: "admin-update-config",
                method: "POST",
                path: "/api/v1/admin/config"
            },
            {
                name: "admin-health",
                method: "GET",
                path: "/api/v1/admin/health"
            },
            {
                name: "admin-get-environment",
                method: "GET",
                path: "/api/v1/server/environment"
            },
            {
                name: "admin-get-capability-matrix",
                method: "GET",
                path: "/api/v1/server/capabilities"
            },
            {
                name: "admin-get-runtime-identity",
                method: "GET",
                path: "/api/v1/system/identity"
            },
            {
                name: "admin-get-auto-start-status",
                method: "GET",
                path: "/api/v1/system/auto-start/status"
            },
            {
                name: "admin-reconcile-auto-start",
                method: "POST",
                path: "/api/v1/admin/system/auto-start/reconcile"
            },
            {
                name: "admin-get-keep-awake-status",
                method: "GET",
                path: "/api/v1/system/keep-awake/status"
            },
            {
                name: "admin-reconcile-keep-awake",
                method: "POST",
                path: "/api/v1/admin/system/keep-awake/reconcile"
            },
            {
                name: "admin-get-fcm-status",
                method: "GET",
                path: "/api/v1/notifications/fcm/status"
            },
            {
                name: "admin-get-vapid-status",
                method: "GET",
                path: "/api/v1/notifications/webpush/status"
            },
            {
                name: "attachment-cache-info",
                method: "GET",
                path: "/api/v1/cache/attachments"
            },
            {
                name: "attachment-cache-clear",
                method: "POST",
                path: "/api/v1/cache/attachments/clear"
            },
            {
                name: "admin-remove-device",
                method: "POST",
                path: "/api/v1/admin/devices/remove"
            },
            {
                name: "admin-list-device-credentials",
                method: "GET",
                path: "/api/v1/admin/device-credentials"
            },
            {
                name: "admin-issue-device-credential",
                method: "POST",
                path: "/api/v1/admin/device-credentials/issue"
            },
            {
                name: "admin-revoke-device-credential",
                method: "POST",
                path: "/api/v1/admin/device-credentials/revoke"
            },
            {
                name: "admin-set-fcm-service-account",
                method: "POST",
                path: "/api/v1/admin/notifications/fcm/service-account"
            },
            {
                name: "admin-clear-fcm-service-account",
                method: "DELETE",
                path: "/api/v1/admin/notifications/fcm/service-account"
            },
            {
                name: "admin-set-fcm-oauth-client",
                method: "PUT",
                path: "/api/v1/admin/notifications/fcm/oauth-client"
            },
            {
                name: "admin-start-firebase-setup",
                method: "POST",
                path: "/api/v1/admin/notifications/fcm/setup"
            },
            {
                name: "admin-get-firebase-setup-status",
                method: "GET",
                path: "/api/v1/admin/notifications/fcm/setup/status"
            },
            {
                name: "admin-get-public-ip",
                method: "GET",
                path: "/api/v1/admin/network/public-ip"
            },
            {
                name: "admin-sync-cloudflare-ddns",
                method: "POST",
                path: "/api/v1/admin/network/cloudflare-ddns/sync"
            },
            {
                name: "admin-activate-lan",
                method: "POST",
                path: "/api/v1/admin/network/lan/activate"
            },
            {
                name: "admin-start-zrok",
                method: "POST",
                path: "/api/v1/admin/network/zrok/start"
            },
            {
                name: "admin-reinject-helper",
                method: "POST",
                path: "/api/v1/admin/private-api/reinject"
            },
            {
                name: "admin-get-tls-status",
                method: "GET",
                path: "/api/v1/tls/status"
            },
            {
                name: "admin-issue-letsencrypt",
                method: "POST",
                path: "/api/v1/admin/tls/letsencrypt/issue"
            },
            {
                name: "admin-get-findmy-key-status",
                method: "GET",
                path: "/api/v1/admin/findmy/keys/status"
            },
            {
                name: "admin-import-findmy-keys",
                method: "POST",
                path: "/api/v1/admin/findmy/keys/import"
            },
            {
                name: "rcs-status",
                method: "GET",
                path: "/api/v1/rcs/status"
            },
            {
                name: "rcs-pair-status",
                method: "GET",
                path: "/api/v1/rcs/pair/status"
            },
            {
                name: "rcs-pair-start",
                method: "POST",
                path: "/api/v1/rcs/pair/start"
            },
            {
                name: "rcs-unpair",
                method: "POST",
                path: "/api/v1/rcs/unpair"
            },
            {
                name: "rcs-reauth-cookies",
                method: "POST",
                path: "/api/v1/rcs/reauth-cookies"
            },
            {
                name: "message-backup-run-now",
                method: "POST",
                path: "/api/v1/message-backup/run"
            },
            {
                name: "message-backup-status",
                method: "GET",
                path: "/api/v1/message-backup/status"
            },
            {
                name: "message-backup-test-connection",
                method: "POST",
                path: "/api/v1/message-backup/test-connection"
            },
            {
                name: "list-webhooks",
                method: "GET",
                path: "/api/v1/webhook"
            },
            {
                name: "create-webhook",
                method: "POST",
                path: "/api/v1/webhook"
            },
            {
                name: "update-webhook",
                method: "PUT",
                path: "/api/v1/webhook/:id"
            },
            {
                name: "delete-webhook",
                method: "DELETE",
                path: "/api/v1/webhook/:id"
            },
            {
                name: "get-chats",
                method: "POST",
                path: "/api/v1/chat/query"
            },
            {
                name: "list-scheduled-messages",
                method: "GET",
                path: "/api/v1/scheduled-message"
            },
            {
                name: "create-scheduled-message",
                method: "POST",
                path: "/api/v1/scheduled-message"
            },
            {
                name: "update-scheduled-message",
                method: "PUT",
                path: "/api/v1/scheduled-message/:id"
            },
            {
                name: "delete-scheduled-message",
                method: "DELETE",
                path: "/api/v1/scheduled-message/:id"
            },
            {
                name: "delete-scheduled-messages",
                method: "DELETE",
                path: "/api/v1/scheduled-message"
            },
            {
                name: "get-statistics-snapshot",
                method: "POST",
                path: "/api/v1/statistics/snapshot"
            }
        ]
    );
    assert.equal(Object.keys(AdminDashboardOperations).length, 69);
});

test("browser route descriptors retain exactly three enumerable own fields", () => {
    for (const route of Object.values(AdminDashboardRoutes)) {
        assert.deepEqual(Reflect.ownKeys(route), ["name", "method", "path"]);
        assert.deepEqual(Object.keys(route), ["name", "method", "path"]);
        for (const key of ["name", "method", "path"] as const) {
            assert.equal(Object.getOwnPropertyDescriptor(route, key)?.enumerable, true);
        }
    }
});

test("dashboard event registry retains its exact frozen browser-safe wire descriptors", () => {
    assert.deepEqual(AdminDashboardEvents, {
        newLog: { name: "new-log" },
        configUpdate: { name: "config-update" },
        configSnapshot: { name: "config-snapshot" },
        newAlert: { name: "new-alert" },
        refreshAlerts: { name: "refresh-alerts" },
        scheduledMessageUpdate: {
            name: "scheduled-message-update",
            payload: null
        },
        messageBackupStatus: { name: "message-backup-status" },
        firebaseSetupStatus: { name: "firebase-setup-status" }
    });
    assert.equal(Object.isFrozen(AdminDashboardEvents), true);
    assert.equal(Object.values(AdminDashboardEvents).every(Object.isFrozen), true);

    const names = Object.values(AdminDashboardEvents).map(event => event.name);
    const exactNames = [
        "new-log",
        "config-update",
        "config-snapshot",
        "new-alert",
        "refresh-alerts",
        "scheduled-message-update",
        "message-backup-status",
        "firebase-setup-status"
    ] as const satisfies readonly AdminDashboardEventName[];
    assert.deepEqual(names, exactNames);
});

test("Firebase setup parser detaches valid states and rejects hostile or malformed values", () => {
    const source = { status: "provisioning", step: "exchanging-token" } as const;
    const parsed = parseFirebaseSetupState(source);
    assertDetachedEqual(parsed, source);
    assert.notEqual(parsed, source);
    assert.deepEqual(parseFirebaseSetupState({ status: "error", error: "PRIVATE_PROVIDER_ERROR" }), {
        status: "error",
        error: FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE
    });

    let getterReads = 0;
    const accessor = Object.defineProperty({}, "status", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "idle";
        }
    });
    const throwingProxy = new Proxy(
        { status: "idle" },
        {
            getPrototypeOf() {
                throw new Error("PRIVATE_PROXY_CANARY");
            }
        }
    );
    for (const malformed of [
        null,
        { status: "idle", extra: true },
        { status: "provisioning", step: "" },
        { status: "completed", projectId: "P".repeat(257) },
        { status: "error", error: "" },
        accessor,
        throwingProxy
    ]) {
        assert.equal(parseFirebaseSetupState(malformed), null);
    }
    assert.equal(getterReads, 0, "hostile Firebase setup accessors are never evaluated");
});

test("dashboard objects reject extra fields and timestamps that are not numeric milliseconds", () => {
    assert.equal(
        DeviceSummarySchema.safeParse({ ...DEVICE_SUMMARY_FIXTURE, token: "must-not-cross-wire" }).success,
        false
    );
    assert.equal(
        DeviceSummarySchema.safeParse({ ...DEVICE_SUMMARY_FIXTURE, createdAt: new Date().toISOString() }).success,
        false
    );
    assert.equal(ContactSchema.safeParse({ ...CONTACTS_SUCCESS_FIXTURE.contacts[0], unexpected: true }).success, false);
});

test("admin single-device removal is strict and the client binds the result to the requested ID", async () => {
    const input = { id: DEVICE_SUMMARY_FIXTURE.id };
    const result = { removed: DEVICE_SUMMARY_FIXTURE.id };
    assert.deepEqual(AdminRemoveDeviceInputSchema.parse(input), input);
    assert.deepEqual(AdminRemoveDeviceResultSchema.parse(result), result);

    for (const invalid of [
        {},
        { id: "" },
        { id: "d".repeat(257) },
        { ...input, privateCanary: "PRIVATE_REMOVE_INPUT_CANARY" }
    ]) {
        assert.equal(AdminRemoveDeviceInputSchema.safeParse(invalid).success, false);
        let transportCalls = 0;
        const client = createAdminContractClient(async () => {
            transportCalls += 1;
            return result;
        });
        const error = await client.removeDevice(invalid as never).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-remove-device input");
        assert.equal(transportCalls, 0);
    }

    const calls: unknown[][] = [];
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        return result;
    });
    assertDetachedEqual(await client.removeDevice(input), result);
    assertPlainDataEqual(calls, [["POST", "/api/v1/admin/devices/remove", input]]);
    assert.notEqual(calls[0]?.[2], input, "the request body is detached before transport");

    for (const invalidResult of [
        { removed: "another-device" },
        { removed: "" },
        { removed: "d".repeat(257) },
        { ...result, privateCanary: "PRIVATE_REMOVE_OUTPUT_CANARY" }
    ]) {
        const error = await createAdminContractClient(async () => invalidResult)
            .removeDevice(input)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-remove-device");
        assert.equal(error.message, "The server returned an invalid response for admin-remove-device");
        assert.doesNotMatch(error.message, /PRIVATE_REMOVE/);
    }

    const mutationError = await createAdminContractClient(async (_method, _path, body) => {
        (body as { id: string }).id = "another-device";
        return { removed: "another-device" };
    })
        .removeDevice(input)
        .catch(reason => reason as Error);
    assert.ok(mutationError instanceof AdminContractViolationError);
    assert.equal(mutationError.operation, "admin-remove-device");
});

test("config patch key families explicitly and uniquely cover the frozen update surface", () => {
    assert.equal(CONFIG_PATCH_KEY_FAMILIES.length, 50);

    const pairedFamilies = CONFIG_PATCH_KEY_FAMILIES.filter(family => family.alias !== null);
    const spellingIndependentFamilies = CONFIG_PATCH_KEY_FAMILIES.filter(family => family.alias === null);
    assert.equal(pairedFamilies.length, 48);
    assert.deepEqual(spellingIndependentFamilies, [
        { canonical: "notifications", alias: null },
        { canonical: "password", alias: null }
    ]);

    const canonicalKeys = CONFIG_PATCH_KEY_FAMILIES.map(family => family.canonical);
    const aliasKeys = pairedFamilies.map(family => family.alias);
    assert.equal(new Set(canonicalKeys).size, canonicalKeys.length, "canonical roles are unique");
    assert.equal(new Set(aliasKeys).size, aliasKeys.length, "alias roles are unique");

    const aliasKeySet = new Set<AcceptedConfigPatchKey>(aliasKeys);
    assert.deepEqual(
        canonicalKeys.filter(key => aliasKeySet.has(key)),
        [],
        "no physical key has both canonical and alias roles"
    );

    const physicalKeys = CONFIG_PATCH_KEY_FAMILIES.flatMap(family =>
        family.alias === null ? [family.canonical] : [family.canonical, family.alias]
    );
    assert.equal(physicalKeys.length, 98);
    assert.equal(new Set(physicalKeys).size, physicalKeys.length, "every physical key appears once");
    assert.deepEqual([...physicalKeys].sort(), [...ACCEPTED_CONFIG_PATCH_KEYS].sort());

    const familyByCanonical = new Map(CONFIG_PATCH_KEY_FAMILIES.map(family => [family.canonical, family] as const));
    assert.deepEqual(
        (
            [
                "configSchemaVersion",
                "setupState",
                "cloudflareDdnsApiToken",
                "messageBackupSmbPassword",
                "enableZrok"
            ] as const
        ).map(key => familyByCanonical.get(key)),
        [
            { canonical: "configSchemaVersion", alias: "config_schema_version" },
            { canonical: "setupState", alias: "setup_state" },
            { canonical: "cloudflareDdnsApiToken", alias: "cloudflare_ddns_api_token" },
            { canonical: "messageBackupSmbPassword", alias: "message_backup_smb_password" },
            { canonical: "enableZrok", alias: "enable_zrok" }
        ],
        "metadata, active secrets, and runtime Zrok enablement families remain explicit"
    );
});

test("config schemas expose the exact finite update surface while keeping legacy reads open", async () => {
    assert.deepEqual(GetConfigInputSchema.parse({ legacy_query: true }), { legacy_query: true });
    assert.equal(Object.keys(SanitizedConfigResultSchema.shape).length, 90);
    assert.equal(ACCEPTED_CONFIG_PATCH_KEYS.length, 98);
    assert.equal(new Set(ACCEPTED_CONFIG_PATCH_KEYS).size, ACCEPTED_CONFIG_PATCH_KEYS.length);
    assert.equal(configPatchTypeIsCoveredByTable, true);
    assert.deepEqual(unadvertisedRuntimeOnlyConfigPatchKeys, runtimeOnlyConfigPatchKeys);
    assert.deepEqual(
        [...ACCEPTED_CONFIG_PATCH_KEYS].sort(),
        [
            ...Object.keys(SanitizedConfigResultSchema.shape).filter(key => key !== "passwordConfigured"),
            ...nonResultConfigPatchKeys,
            ...runtimeOnlyConfigPatchKeys
        ].sort()
    );
    for (const key of ACCEPTED_CONFIG_PATCH_KEYS) {
        assert.equal(isAcceptedConfigPatchKey(key), true, key);
        assert.equal(hasOnlyAcceptedConfigPatchKeys({ [key]: undefined }), true, key);
        const parsedTombstone = UpdateConfigInputSchema.parse({ [key]: undefined });
        assert.equal(Object.hasOwn(parsedTombstone, key), true, `${key}: the tombstone stays present`);
        assert.equal(parsedTombstone[key], undefined, `${key}: the tombstone value stays undefined`);
    }
    for (const key of [
        "legacy_plugin_value",
        "futureConfigKey",
        "zrokReservedToken",
        "zrok_reserved_token",
        "__proto__",
        "constructor",
        "prototype"
    ]) {
        assert.equal(isAcceptedConfigPatchKey(key), false, key);
        for (const value of ["PRIVATE_UNKNOWN_CONFIG_CANARY", undefined]) {
            const input = Object.defineProperty({ setup_state: "complete" }, key, {
                value,
                enumerable: true,
                configurable: true,
                writable: true
            });
            assert.equal(
                UpdateConfigInputSchema.safeParse(input).success,
                false,
                `${key}:${String(value)}: every unknown own property is rejected`
            );
            assert.equal(hasOnlyAcceptedConfigPatchKeys(input), false, key);
        }
    }

    const privateWritePatch = {
        password: "PRIVATE_PASSWORD_CANARY",
        cloudflareDdnsApiToken: "PRIVATE_CF_CANONICAL_CANARY",
        cloudflare_ddns_api_token: "PRIVATE_CF_ALIAS_CANARY",
        messageBackupSmbPassword: "PRIVATE_SMB_CANONICAL_CANARY",
        message_backup_smb_password: "PRIVATE_SMB_ALIAS_CANARY",
        enableZrok: true,
        enable_zrok: false,
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                serviceAccount: { private_key: "PRIVATE_FCM_SERVICE_ACCOUNT_CANARY" },
                oauthClientSecret: "PRIVATE_FCM_OAUTH_CANARY"
            },
            webpush: {
                enabled: true,
                vapidPrivateKey: "PRIVATE_VAPID_CANARY"
            }
        }
    };
    assert.deepEqual(UpdateConfigInputSchema.parse(privateWritePatch), privateWritePatch);
    for (const input of [
        {
            tlsEnabled: "PRIVATE_EARLIER_MALFORMED_CANONICAL_LOSER",
            tls_enabled: true
        },
        {
            tls_enabled: true,
            tlsEnabled: "PRIVATE_LATER_MALFORMED_CANONICAL_WINNER"
        }
    ]) {
        const parsed = UpdateConfigInputSchema.parse(input);
        assert.deepEqual(
            Object.keys(parsed),
            Object.keys(input),
            "the contract preserves canonical/alias request order for downstream winner selection"
        );
        assert.deepEqual(parsed, input, "the shared boundary leaves malformed-loser values to BBD authority");
    }
    assert.deepEqual(SanitizedConfigResultSchema.parse(SANITIZED_CONFIG_FIXTURE), SANITIZED_CONFIG_FIXTURE);
    assert.equal(SanitizedConfigResultSchema.safeParse({ ...SANITIZED_CONFIG_FIXTURE, socketPort: 0 }).success, false);
    assert.equal(
        SanitizedConfigResultSchema.safeParse({ ...SANITIZED_CONFIG_FIXTURE, unexpected: true }).success,
        false
    );

    assert.deepEqual(retiredConfigPatchKeysAreAbsent, retiredConfigKeys);
    for (const retiredKey of retiredConfigKeys) {
        assert.equal(isAcceptedConfigPatchKey(retiredKey), false, `${retiredKey}: absent from accepted keys`);
        assert.equal(
            hasOnlyAcceptedConfigPatchKeys({ [retiredKey]: undefined }),
            false,
            `${retiredKey}: a retired tombstone is not accepted`
        );
        assert.equal(
            SanitizedConfigResultSchema.safeParse({
                ...SANITIZED_CONFIG_FIXTURE,
                [retiredKey]: retiredConfigValues[retiredKey]
            }).success,
            false,
            retiredKey
        );
        for (const value of [retiredConfigValues[retiredKey], undefined]) {
            const rejected = UpdateConfigInputSchema.safeParse({
                setup_state: "complete",
                [retiredKey]: value
            });
            assert.equal(rejected.success, false, `${retiredKey}: every own retired value rejects`);
            if (!rejected.success) {
                assert.deepEqual(
                    rejected.error.issues,
                    [
                        {
                            code: "custom",
                            path: [retiredKey],
                            message: "Retired fields cannot be updated through configuration"
                        }
                    ],
                    `${retiredKey}: retirement is explicit rather than an unknown-key fallback`
                );
            }
        }
    }

    for (const secretField of [
        "password",
        "cloudflareDdnsApiToken",
        "cloudflare_ddns_api_token",
        "messageBackupSmbPassword",
        "message_backup_smb_password"
    ]) {
        assert.equal(
            SanitizedConfigResultSchema.safeParse({
                ...SANITIZED_CONFIG_FIXTURE,
                [secretField]: "PRIVATE_CONFIG_SCHEMA_CANARY"
            }).success,
            false,
            secretField
        );
    }
    for (const [privateField, value] of [
        ["enableZrok", true],
        ["enable_zrok", false]
    ] as const) {
        assert.equal(
            SanitizedConfigResultSchema.safeParse({
                ...SANITIZED_CONFIG_FIXTURE,
                [privateField]: value
            }).success,
            false,
            privateField
        );
    }
    assert.equal(
        SanitizedConfigResultSchema.safeParse({
            ...SANITIZED_CONFIG_FIXTURE,
            notifications: {
                ...SANITIZED_CONFIG_FIXTURE.notifications,
                fcm: {
                    ...SANITIZED_CONFIG_FIXTURE.notifications.fcm,
                    oauthClientSecret: "PRIVATE_NESTED_CONFIG_CANARY"
                }
            }
        }).success,
        false
    );
    assert.equal(
        SanitizedConfigResultSchema.safeParse({
            ...SANITIZED_CONFIG_FIXTURE,
            auto_start_method: "launch-agent",
            tunnel_provider: "cloudflare",
            proxyService: null,
            proxy_service: null
        }).success,
        true,
        "reviewed historical aliases retain their compatibility values"
    );

    for (const alias of ["unset", "login-item", "none", "launch-agent"] as const) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, auto_start_method: alias };
        assert.equal(SanitizedConfigResultSchema.safeParse(response).success, true, `${alias}: server schema`);
        assertDetachedEqual(
            await createAdminContractClient(async () => response).getConfig(),
            response,
            `${alias}: dependency-free browser guard`
        );
    }

    for (const alias of ["launchd", "", true, 1, null, { method: "login-item" }]) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, auto_start_method: alias };
        assert.equal(SanitizedConfigResultSchema.safeParse(response).success, false, `${String(alias)}: server schema`);
        await assert.rejects(
            createAdminContractClient(async () => response).getConfig(),
            error => error instanceof AdminContractViolationError && error.operation === "get-config",
            `${String(alias)}: dependency-free browser guard`
        );
    }

    for (const provider of ["zrok", "lan", "none"] as const) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, tunnelProvider: provider };
        assert.equal(
            SanitizedConfigResultSchema.safeParse(response).success,
            true,
            `${provider}: canonical server schema`
        );
        assertDetachedEqual(
            await createAdminContractClient(async () => response).getConfig(),
            response,
            `${provider}: canonical dependency-free browser guard`
        );
    }

    for (const provider of ["cloudflare", "ngrok", "", true, 1, null, { provider: "zrok" }]) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, tunnelProvider: provider };
        assert.equal(
            SanitizedConfigResultSchema.safeParse(response).success,
            false,
            `${String(provider)}: canonical server schema`
        );
        await assert.rejects(
            createAdminContractClient(async () => response).getConfig(),
            error => error instanceof AdminContractViolationError && error.operation === "get-config",
            `${String(provider)}: canonical dependency-free browser guard`
        );
    }

    for (const alias of ["cloudflare", "zrok", "lan", "none"] as const) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, tunnel_provider: alias };
        assert.equal(SanitizedConfigResultSchema.safeParse(response).success, true, `${alias}: alias server schema`);
        assertDetachedEqual(
            await createAdminContractClient(async () => response).getConfig(),
            response,
            `${alias}: alias dependency-free browser guard`
        );
    }

    for (const alias of ["ngrok", "", true, 1, null, { provider: "zrok" }]) {
        const response = { ...SANITIZED_CONFIG_FIXTURE, tunnel_provider: alias };
        assert.equal(
            SanitizedConfigResultSchema.safeParse(response).success,
            false,
            `${String(alias)}: alias server schema`
        );
        await assert.rejects(
            createAdminContractClient(async () => response).getConfig(),
            error => error instanceof AdminContractViolationError && error.operation === "get-config",
            `${String(alias)}: alias dependency-free browser guard`
        );
    }

    for (const key of ["enable_private_api", "enable_ft_private_api", "tls_enabled"] as const) {
        for (const alias of [false, true]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: alias };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                true,
                `${key}:${alias}: server schema`
            );
            assertDetachedEqual(
                await createAdminContractClient(async () => response).getConfig(),
                response,
                `${key}:${alias}: dependency-free browser guard`
            );
        }

        for (const alias of [0, 1, "true", null, { enabled: true }]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: alias };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                false,
                `${key}:${String(alias)}: server schema`
            );
            await assert.rejects(
                createAdminContractClient(async () => response).getConfig(),
                error => error instanceof AdminContractViolationError && error.operation === "get-config",
                `${key}:${String(alias)}: dependency-free browser guard`
            );
        }
    }

    for (const key of ["rcsPingMinutes", "rcs_ping_minutes"] as const) {
        for (const minutes of [1, 239]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: minutes };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                true,
                `${key}:${minutes}: server schema`
            );
            assertDetachedEqual(
                await createAdminContractClient(async () => response).getConfig(),
                response,
                `${key}:${minutes}: dependency-free browser guard`
            );
        }

        for (const minutes of [0, 240, 1.5, Number.MAX_SAFE_INTEGER]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: minutes };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                false,
                `${key}:${minutes}: server schema`
            );
            await assert.rejects(
                createAdminContractClient(async () => response).getConfig(),
                error => error instanceof AdminContractViolationError && error.operation === "get-config",
                `${key}:${minutes}: dependency-free browser guard`
            );
        }
    }

    for (const key of ["tlsPort", "tls_port"] as const) {
        for (const port of [1, 1235, 65_535]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: port };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                true,
                `${key}:${port}: server schema`
            );
            assertDetachedEqual(
                await createAdminContractClient(async () => response).getConfig(),
                response,
                `${key}:${port}: dependency-free browser guard`
            );
        }

        for (const port of [
            0,
            65_536,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            "1235",
            false,
            true,
            null,
            { port: 1235 }
        ]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: port };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                false,
                `${key}:${String(port)}: server schema`
            );
            await assert.rejects(
                createAdminContractClient(async () => response).getConfig(),
                error => error instanceof AdminContractViolationError && error.operation === "get-config",
                `${key}:${String(port)}: dependency-free browser guard`
            );
        }
    }

    for (const key of ["tlsMode", "tls_mode"] as const) {
        for (const mode of ["self-signed", "letsencrypt", "custom"] as const) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: mode };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                true,
                `${key}:${mode}: server schema`
            );
            assertDetachedEqual(
                await createAdminContractClient(async () => response).getConfig(),
                response,
                `${key}:${mode}: dependency-free browser guard`
            );
        }

        for (const mode of [
            "Self-Signed",
            "letsencrypt ",
            "CUSTOM",
            "unknown",
            "",
            false,
            1,
            null,
            { mode: "custom" }
        ]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: mode };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                false,
                `${key}:${String(mode)}: server schema`
            );
            await assert.rejects(
                createAdminContractClient(async () => response).getConfig(),
                error => error instanceof AdminContractViolationError && error.operation === "get-config",
                `${key}:${String(mode)}: dependency-free browser guard`
            );
        }
    }

    for (const key of ["tlsCertPath", "tls_cert_path", "tlsKeyPath", "tls_key_path"] as const) {
        for (const filePath of [
            "",
            "  ../Certificates/Certificate File.pem  ",
            "relative/Private Key.pem\n"
        ] as const) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: filePath };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                true,
                `${key}:${JSON.stringify(filePath)}: server schema accepts the exact independent string leaf`
            );
            assertDetachedEqual(
                await createAdminContractClient(async () => response).getConfig(),
                response,
                `${key}:${JSON.stringify(filePath)}: dependency-free browser guard preserves the exact string`
            );
        }

        for (const filePath of [false, true, 1, null, { path: "/tmp/file.pem" }, ["/tmp/file.pem"]]) {
            const response = { ...SANITIZED_CONFIG_FIXTURE, [key]: filePath };
            assert.equal(
                SanitizedConfigResultSchema.safeParse(response).success,
                false,
                `${key}:${String(filePath)}: server schema rejects a non-string leaf`
            );
            await assert.rejects(
                createAdminContractClient(async () => response).getConfig(),
                error => error instanceof AdminContractViolationError && error.operation === "get-config",
                `${key}:${String(filePath)}: dependency-free browser guard rejects a non-string leaf`
            );
        }
    }

    assert.equal(AdminDashboardOperations.getConfig.inputSchema, GetConfigInputSchema);
    assert.equal(AdminDashboardOperations.getConfig.outputSchema, SanitizedConfigResultSchema);
    assert.equal(AdminDashboardOperations.updateConfig.inputSchema, UpdateConfigInputSchema);
    assert.equal(AdminDashboardOperations.updateConfig.outputSchema, SanitizedConfigResultSchema);
});

test("ConfigPatch covers every reviewed dashboard key without advertising runtime-only fields", () => {
    const dashboardPatch = {
        config_schema_version: 1,
        setup_state: "complete",
        socket_port: 1234,
        server_address: "https://example.test",
        password: "write-only",
        auto_caffeinate: true,
        auto_start: true,
        auto_start_method: "login-item",
        enable_private_api: true,
        enable_ft_private_api: true,
        encrypt_coms: true,
        tunnel_provider: "none",
        cloudflare_ddns_enabled: true,
        cloudflare_ddns_api_token: "write-only",
        cloudflare_ddns_record: "bb.example.test",
        cloudflare_ddns_zone: "example.test",
        cloudflare_ddns_proxied: false,
        cloudflare_ddns_interval_seconds: 300,
        tls_enabled: true,
        tls_port: 1235,
        tls_mode: "self-signed",
        tls_cert_path: "/tmp/cert.pem",
        tls_key_path: "/tmp/key.pem",
        tls_domain: "bb.example.test",
        acme_email: "owner@example.test",
        acme_staging: false,
        rcs_enabled: true,
        rcs_ping_minutes: 20,
        rcs_reconcile_enabled: true,
        rcs_discovery_minutes: 5,
        open_findmy_on_startup: true,
        message_backup_enabled: true,
        message_backup_destination_type: "folder",
        message_backup_folder_path: "/tmp/backups",
        message_backup_smb_url: "smb://nas/backups",
        message_backup_smb_username: "owner",
        message_backup_smb_password: "write-only",
        message_backup_interval: "daily",
        message_backup_retain_snapshots: 7,
        persist_logs: true,
        error_log_ingestion_enabled: true,
        tutorial_is_done: true,
        proxy_service: "Dynamic DNS",
        start_minimized: true,
        start_via_terminal: true,
        use_custom_certificate: true,
        facetime_calling: true,
        hide_dock_icon: true,
        notifications: {
            defaultProvider: "fcm",
            fcm: { enabled: true, oauthClientId: "client-id" },
            webpush: { enabled: false, vapidPublicKey: "public-key" }
        }
    } satisfies ConfigPatch;

    assert.equal(Object.keys(dashboardPatch).length, 49);
    assert.equal(dashboardPatch.config_schema_version, 1);
    assert.equal(dashboardPatch.setup_state, "complete");
});

test("typed client uses reviewed routes and returns validated data", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return operationKey({ method, path }) === operationKey(AdminDashboardOperations.queryContacts)
            ? CONTACTS_SUCCESS_FIXTURE
            : LIST_DEVICES_SUCCESS_FIXTURE;
    });
    const query = { addresses: ["person@example.test"] };

    assertDetachedEqual(await client.listDevices(), LIST_DEVICES_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.queryContacts(query), CONTACTS_SUCCESS_FIXTURE);
    assertPlainDataEqual(calls, [
        expectedCall(AdminDashboardOperations.listDevices),
        expectedCall(AdminDashboardOperations.queryContacts, query)
    ]);
});

test("browser client preserves omitted, explicit-empty, and validated-body transport arity", async () => {
    const calls: Array<{ length: number; values: unknown[] }> = [];
    const query = { addresses: ["person@example.test"] };
    const client = createAdminContractClient(async (...args) => {
        calls.push({ length: args.length, values: Array.from(args) });
        const [method, path] = args;
        const key = operationKey({ method, path });
        if (key === operationKey(AdminDashboardOperations.getConfig)) return SANITIZED_CONFIG_FIXTURE;
        if (key === operationKey(AdminDashboardOperations.updateConfig)) return SANITIZED_CONFIG_FIXTURE;
        if (key === operationKey(AdminDashboardOperations.getEnvironment)) return ENVIRONMENT_INFO_FIXTURE;
        if (key === operationKey(AdminDashboardOperations.getRuntimeIdentity)) {
            return RUNTIME_IDENTITY_DETECTED_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.getAutoStartStatus)) {
            return AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.reconcileAutoStart)) {
            return AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.getKeepAwakeStatus)) {
            return KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.reconcileKeepAwake)) {
            return KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.startFirebaseSetup)) {
            return START_FIREBASE_SETUP_SUCCESS_FIXTURE;
        }
        if (key === operationKey(AdminDashboardOperations.unpairRcs)) return RCS_UNPAIR_SUCCESS_FIXTURE;
        if (key === operationKey(AdminDashboardOperations.queryContacts)) return CONTACTS_SUCCESS_FIXTURE;
        throw new Error("unexpected transport call");
    });

    await client.getConfig();
    await client.updateConfig(UPDATE_CONFIG_INPUT_FIXTURE);
    await client.getEnvironment();
    await client.getRuntimeIdentity();
    await client.getAutoStartStatus();
    await client.reconcileAutoStart();
    await client.getKeepAwakeStatus();
    await client.reconcileKeepAwake();
    await client.startFirebaseSetup();
    await client.unpairRcs();
    await client.queryContacts(query);

    assertPlainDataEqual(calls, [
        {
            length: 2,
            values: [AdminDashboardOperations.getConfig.method, AdminDashboardOperations.getConfig.path]
        },
        {
            length: 3,
            values: [
                AdminDashboardOperations.updateConfig.method,
                AdminDashboardOperations.updateConfig.path,
                UPDATE_CONFIG_INPUT_FIXTURE
            ]
        },
        {
            length: 2,
            values: [AdminDashboardOperations.getEnvironment.method, AdminDashboardOperations.getEnvironment.path]
        },
        {
            length: 2,
            values: [
                AdminDashboardOperations.getRuntimeIdentity.method,
                AdminDashboardOperations.getRuntimeIdentity.path
            ]
        },
        {
            length: 2,
            values: [
                AdminDashboardOperations.getAutoStartStatus.method,
                AdminDashboardOperations.getAutoStartStatus.path
            ]
        },
        {
            length: 3,
            values: [
                AdminDashboardOperations.reconcileAutoStart.method,
                AdminDashboardOperations.reconcileAutoStart.path,
                {}
            ]
        },
        {
            length: 2,
            values: [
                AdminDashboardOperations.getKeepAwakeStatus.method,
                AdminDashboardOperations.getKeepAwakeStatus.path
            ]
        },
        {
            length: 3,
            values: [
                AdminDashboardOperations.reconcileKeepAwake.method,
                AdminDashboardOperations.reconcileKeepAwake.path,
                {}
            ]
        },
        {
            length: 3,
            values: [
                AdminDashboardOperations.startFirebaseSetup.method,
                AdminDashboardOperations.startFirebaseSetup.path,
                {}
            ]
        },
        {
            length: 2,
            values: [AdminDashboardOperations.unpairRcs.method, AdminDashboardOperations.unpairRcs.path]
        },
        {
            length: 3,
            values: [AdminDashboardOperations.queryContacts.method, AdminDashboardOperations.queryContacts.path, query]
        }
    ]);
});

test("config client preserves reviewed private keys while detaching input and full output", async () => {
    const mutableResponse = structuredClone(SANITIZED_CONFIG_FIXTURE);
    let transportedBody: unknown;
    let transportedSnapshot: unknown;
    const client = createAdminContractClient(async (method, path, body) => {
        if (operationKey({ method, path }) === operationKey(AdminDashboardOperations.getConfig)) {
            return mutableResponse;
        }
        if (operationKey({ method, path }) === operationKey(AdminDashboardOperations.updateConfig)) {
            transportedBody = body;
            transportedSnapshot = structuredClone(body);
            const fcm = (
                body as {
                    notifications?: { fcm?: { transportOnly?: boolean } };
                }
            ).notifications?.fcm;
            if (fcm) fcm.transportOnly = true;
            return mutableResponse;
        }
        throw new Error("unexpected config transport call");
    });
    const mutablePatch = {
        setup_state: "complete" as const,
        enableZrok: true,
        enable_zrok: false,
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                oauthClientSecret: "PRIVATE_OAUTH_BEFORE_CALL"
            },
            webpush: {
                enabled: false,
                vapidPrivateKey: "PRIVATE_VAPID_BEFORE_CALL"
            }
        }
    };

    const pending = client.updateConfig(mutablePatch as unknown as ConfigPatch);
    mutablePatch.notifications.fcm.oauthClientSecret = "PRIVATE_OAUTH_CALLER_AFTER_CALL";
    const updated = await pending;
    const read = await client.getConfig();

    assert.deepEqual(transportedSnapshot, {
        setup_state: "complete",
        enableZrok: true,
        enable_zrok: false,
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                oauthClientSecret: "PRIVATE_OAUTH_BEFORE_CALL"
            },
            webpush: {
                enabled: false,
                vapidPrivateKey: "PRIVATE_VAPID_BEFORE_CALL"
            }
        }
    });
    assert.notEqual(transportedBody, mutablePatch);
    assert.equal(mutablePatch.notifications.fcm.oauthClientSecret, "PRIVATE_OAUTH_CALLER_AFTER_CALL");
    assert.equal("transportOnly" in mutablePatch.notifications.fcm, false);
    assert.notEqual(updated, mutableResponse);
    assert.notEqual(read, mutableResponse);
    assert.notEqual(read, updated);
    mutableResponse.socketPort = 65535;
    assert.equal(updated.socketPort, SANITIZED_CONFIG_FIXTURE.socketPort);
    assert.equal(read.socketPort, SANITIZED_CONFIG_FIXTURE.socketPort);
});

test("config update rejects hostile and non-JSON input before transport without reflection", async () => {
    let getterReads = 0;
    const accessor = Object.defineProperty({}, "PRIVATE_CONFIG_INPUT_ACCESSOR", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "must-not-be-read";
        }
    });
    const nonEnumerable = { setup_state: "complete" };
    Object.defineProperty(nonEnumerable, "PRIVATE_CONFIG_INPUT_HIDDEN", {
        value: true,
        enumerable: false
    });
    const symbol = {
        setup_state: "complete",
        [Symbol("PRIVATE_CONFIG_INPUT_SYMBOL")]: true
    };
    const customPrototype = Object.assign(Object.create({ PRIVATE_CONFIG_INPUT_PROTOTYPE: true }), {
        setup_state: "complete"
    });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sparse = new Array(1);
    const unknownOwnKey = (key: string, value: unknown): Record<string, unknown> =>
        Object.defineProperty({ setup_state: "complete" }, key, {
            value,
            enumerable: true,
            configurable: true,
            writable: true
        });
    const hostileInputs = [
        accessor,
        new Proxy(
            { setup_state: "complete" },
            {
                ownKeys() {
                    throw new Error("PRIVATE_CONFIG_INPUT_PROXY");
                }
            }
        ),
        nonEnumerable,
        symbol,
        customPrototype,
        { password: 42n },
        { socketPort: Number.NaN },
        { tlsPort: Number.POSITIVE_INFINITY },
        { setup_state: undefined },
        { notifications: { nested: undefined } },
        { notifications: sparse },
        { notifications: cycle },
        unknownOwnKey("legacy_plugin", { privateValue: "PRIVATE_PLUGIN_CANARY" }),
        unknownOwnKey("legacy_plugin", undefined),
        unknownOwnKey("zrokReservedToken", "PRIVATE_RESERVED_TOKEN_CANARY"),
        unknownOwnKey("zrokReservedToken", undefined),
        unknownOwnKey("zrok_reserved_token", "PRIVATE_RESERVED_TOKEN_ALIAS_CANARY"),
        unknownOwnKey("zrok_reserved_token", undefined),
        unknownOwnKey("__proto__", "PRIVATE_PROTO_CANARY"),
        unknownOwnKey("__proto__", undefined),
        unknownOwnKey("constructor", "PRIVATE_CONSTRUCTOR_CANARY"),
        unknownOwnKey("constructor", undefined),
        unknownOwnKey("prototype", "PRIVATE_PROTOTYPE_CANARY"),
        unknownOwnKey("prototype", undefined),
        ...retiredConfigKeys.map(key => ({
            setup_state: "complete",
            [key]: retiredConfigValues[key]
        })),
        ...retiredConfigKeys.map(key => ({
            setup_state: "complete",
            [key]: undefined
        }))
    ];

    for (const input of hostileInputs) {
        let transportCalls = 0;
        const error = await createAdminContractClient(async () => {
            transportCalls += 1;
            return SANITIZED_CONFIG_FIXTURE;
        })
            .updateConfig(input as ConfigPatch)
            .catch(reason => reason as Error);

        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-update-config input");
        assert.equal(error.message, "The server returned an invalid response for admin-update-config input");
        assert.doesNotMatch(error.message, /PRIVATE_/);
        assert.equal(transportCalls, 0);
    }
    assert.equal(getterReads, 0, "config input accessors are rejected without evaluation");
});

test("config results reject strict-shape drift and hostile graphs with fixed private errors", async () => {
    const malformedOutputs = [
        { ...SANITIZED_CONFIG_FIXTURE, password: "PRIVATE_CONFIG_OUTPUT_PASSWORD" },
        { ...SANITIZED_CONFIG_FIXTURE, privateConfig: "PRIVATE_CONFIG_OUTPUT_UNKNOWN" },
        { ...SANITIZED_CONFIG_FIXTURE, socketPort: 70_000 },
        {
            ...SANITIZED_CONFIG_FIXTURE,
            notifications: {
                ...SANITIZED_CONFIG_FIXTURE.notifications,
                webpush: {
                    ...SANITIZED_CONFIG_FIXTURE.notifications.webpush,
                    vapidPrivateKey: "PRIVATE_CONFIG_OUTPUT_VAPID"
                }
            }
        },
        // The daemon that serves this dashboard never returns a retired field (some pre-remediation
        // builds labelled 2.0.15 did), so even a well-typed one is now drift.
        ...retiredConfigKeys.map(key => ({
            ...SANITIZED_CONFIG_FIXTURE,
            [key]: retiredConfigValues[key]
        })),
        ...retiredConfigKeys.map(key => ({
            ...SANITIZED_CONFIG_FIXTURE,
            [key]: { privateValue: "PRIVATE_CONFIG_OUTPUT_RETIRED" }
        }))
    ];
    for (const output of malformedOutputs) {
        for (const [operation, invoke] of [
            ["get-config", (client: ReturnType<typeof createAdminContractClient>) => client.getConfig()],
            [
                "admin-update-config",
                (client: ReturnType<typeof createAdminContractClient>) =>
                    client.updateConfig({ setup_state: "complete" })
            ]
        ] as const) {
            const error = await invoke(createAdminContractClient(async () => output)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.equal(error.message, `The server returned an invalid response for ${operation}`);
            assert.doesNotMatch(error.message, /PRIVATE_CONFIG_OUTPUT/);
        }
    }

    let getterReads = 0;
    const accessor = { ...SANITIZED_CONFIG_FIXTURE } as Record<string, unknown>;
    Object.defineProperty(accessor, "computerId", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_CONFIG_OUTPUT_RETIRED_ACCESSOR";
        }
    });
    const nonEnumerable = { ...SANITIZED_CONFIG_FIXTURE };
    Object.defineProperty(nonEnumerable, "PRIVATE_CONFIG_OUTPUT_HIDDEN", {
        value: true,
        enumerable: false
    });
    const symbol = {
        ...SANITIZED_CONFIG_FIXTURE,
        [Symbol("PRIVATE_CONFIG_OUTPUT_SYMBOL")]: true
    };
    const customPrototype = Object.assign(
        Object.create({ PRIVATE_CONFIG_OUTPUT_PROTOTYPE: true }),
        SANITIZED_CONFIG_FIXTURE
    );
    const hostileOutputs = [
        accessor,
        new Proxy(
            { ...SANITIZED_CONFIG_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_CONFIG_OUTPUT_PROXY");
                }
            }
        ),
        nonEnumerable,
        symbol,
        customPrototype
    ];
    for (const output of hostileOutputs) {
        for (const [operation, invoke] of [
            ["get-config", (client: ReturnType<typeof createAdminContractClient>) => client.getConfig()],
            [
                "admin-update-config",
                (client: ReturnType<typeof createAdminContractClient>) =>
                    client.updateConfig({ setup_state: "complete" })
            ]
        ] as const) {
            const error = await invoke(createAdminContractClient(async () => output)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.equal(error.message, `The server returned an invalid response for ${operation}`);
            assert.doesNotMatch(error.message, /PRIVATE_CONFIG_OUTPUT/);
        }
    }
    assert.equal(getterReads, 0, "config output accessors are rejected without evaluation");
});

test("simple client wrappers preserve Promise timing, extraction, arity, and fresh bodies", async () => {
    const noBodyCases = [
        ["getEnvironment", AdminDashboardOperations.getEnvironment, ENVIRONMENT_INFO_FIXTURE],
        ["getRuntimeIdentity", AdminDashboardOperations.getRuntimeIdentity, RUNTIME_IDENTITY_DETECTED_FIXTURE],
        ["getAutoStartStatus", AdminDashboardOperations.getAutoStartStatus, AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE],
        ["getKeepAwakeStatus", AdminDashboardOperations.getKeepAwakeStatus, KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE],
        ["getFcmStatus", AdminDashboardOperations.getFcmStatus, FCM_STATUS_CONFIGURED_FIXTURE],
        ["getWebPushStatus", AdminDashboardOperations.getWebPushStatus, WEBPUSH_STATUS_CONFIGURED_FIXTURE],
        ["getAttachmentCacheInfo", AdminDashboardOperations.getAttachmentCacheInfo, ATTACHMENT_CACHE_INFO_FIXTURE],
        ["clearAttachmentCache", AdminDashboardOperations.clearAttachmentCache, ATTACHMENT_CACHE_CLEAR_FIXTURE],
        ["listDevices", AdminDashboardOperations.listDevices, LIST_DEVICES_SUCCESS_FIXTURE],
        ["sendTestNotification", AdminDashboardOperations.sendTestNotification, SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE],
        ["purgeDevices", AdminDashboardOperations.purgeDevices, PURGE_DEVICES_SUCCESS_FIXTURE],
        ["disableWebPush", AdminDashboardOperations.disableWebPush, WEBPUSH_MUTATION_SUCCESS_FIXTURE],
        ["clearFcmServiceAccount", AdminDashboardOperations.clearFcmServiceAccount, FCM_MUTATION_SUCCESS_FIXTURE],
        ["getPublicIp", AdminDashboardOperations.getPublicIp, PUBLIC_IP_SUCCESS_FIXTURE],
        ["listContacts", AdminDashboardOperations.listContacts, CONTACTS_SUCCESS_FIXTURE],
        [
            "contactPermissionStatus",
            AdminDashboardOperations.contactPermissionStatus,
            CONTACT_PERMISSION_SUCCESS_FIXTURE
        ],
        [
            "requestContactPermission",
            AdminDashboardOperations.requestContactPermission,
            CONTACT_PERMISSION_SUCCESS_FIXTURE
        ],
        ["getPermissions", AdminDashboardOperations.getPermissions, PERMISSIONS_SUCCESS_FIXTURE],
        [
            "getPrivateApiRequirements",
            AdminDashboardOperations.getPrivateApiRequirements,
            PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE
        ],
        ["getPrivateApiStatus", AdminDashboardOperations.getPrivateApiStatus, PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE],
        ["getTlsStatus", AdminDashboardOperations.getTlsStatus, TLS_RUNTIME_STATUS_FALLBACK_FIXTURE],
        ["getFindMyKeyStatus", AdminDashboardOperations.getFindMyKeyStatus, FIND_MY_KEYS_STATUS_FIXTURE],
        ["getRcsStatus", AdminDashboardOperations.getRcsStatus, RCS_STATUS_RUNNING_FIXTURE],
        ["getRcsPairStatus", AdminDashboardOperations.getRcsPairStatus, RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE],
        ["unpairRcs", AdminDashboardOperations.unpairRcs, RCS_UNPAIR_SUCCESS_FIXTURE],
        ["runMessageBackupNow", AdminDashboardOperations.runMessageBackupNow, MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE],
        ["getMessageBackupStatus", AdminDashboardOperations.getMessageBackupStatus, MESSAGE_BACKUP_STATUS_FIXTURE],
        [
            "testMessageBackupConnection",
            AdminDashboardOperations.testMessageBackupConnection,
            MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
        ],
        ["listAlerts", AdminDashboardOperations.listAlerts, LIST_ALERTS_SUCCESS_FIXTURE],
        ["clearAlerts", AdminDashboardOperations.clearAlerts, CLEAR_ALERTS_SUCCESS_FIXTURE],
        ["clearLogs", AdminDashboardOperations.clearLogs, CLEAR_LOGS_SUCCESS_FIXTURE]
    ] as const;
    for (const [methodName, operation, response] of noBodyCases) {
        const calls: unknown[][] = [];
        const client = createAdminContractClient(async (...args) => {
            calls.push(args);
            return response;
        });
        const method = client[methodName] as () => Promise<unknown>;
        assert.equal(method.length, 0, methodName);
        const pending = method();
        assert.ok(pending instanceof Promise, `${methodName} returns a Promise`);
        assertDetachedEqual(await pending, response);
        assert.deepEqual(calls, [[operation.method, operation.path]], `${methodName} omits a body argument`);
    }

    const emptyBodyCases = [
        ["reconcileAutoStart", AdminDashboardOperations.reconcileAutoStart, AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE],
        ["startFirebaseSetup", AdminDashboardOperations.startFirebaseSetup, START_FIREBASE_SETUP_SUCCESS_FIXTURE],
        ["syncCloudflareDdns", AdminDashboardOperations.syncCloudflareDdns, CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE],
        ["activateLan", AdminDashboardOperations.activateLan, ACTIVATE_LAN_SUCCESS_FIXTURE],
        ["startZrok", AdminDashboardOperations.startZrok, START_ZROK_READY_FIXTURE],
        ["reconcileKeepAwake", AdminDashboardOperations.reconcileKeepAwake, KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE],
        ["reinjectHelper", AdminDashboardOperations.reinjectHelper, REINJECT_HELPER_SUCCESS_FIXTURE]
    ] as const;
    for (const [methodName, operation, response] of emptyBodyCases) {
        const calls: unknown[][] = [];
        const client = createAdminContractClient(async (...args) => {
            calls.push(args);
            return response;
        });
        const method = client[methodName] as () => Promise<unknown>;
        assert.equal(method.length, 0, methodName);
        const first = method();
        const second = method();
        assert.ok(first instanceof Promise && second instanceof Promise, `${methodName} returns Promises`);
        assertDetachedEqual(await Promise.all([first, second]), [response, response]);
        assert.equal(calls.length, 2);
        for (const call of calls) {
            assertPlainDataEqual(call, [operation.method, operation.path, {}]);
        }
        assert.notEqual(calls[0]?.[2], calls[1]?.[2], `${methodName} creates a fresh empty body per call`);
    }

    const strictInputCases = [
        [
            "setFcmServiceAccount",
            AdminDashboardOperations.setFcmServiceAccount,
            {
                projectId: "example-firebase-project",
                clientEmail: "firebase@example.test",
                privateKey: "PRIVATE_INPUT_ONLY"
            },
            SET_FCM_SERVICE_ACCOUNT_SUCCESS_FIXTURE
        ],
        [
            "queryContacts",
            AdminDashboardOperations.queryContacts,
            { addresses: ["person@example.test"] },
            CONTACTS_SUCCESS_FIXTURE
        ],
        [
            "importFindMyKeys",
            AdminDashboardOperations.importFindMyKeys,
            { sourceDir: "/Users/example/findmy-key-extractor/keys" },
            FIND_MY_KEYS_IMPORT_FIXTURE
        ],
        [
            "startRcsPairing",
            AdminDashboardOperations.startRcsPairing,
            { cookies: "  SID=raw-pair-cookie; HSID=raw-pair-cookie  " },
            RCS_PAIR_START_FIXTURE
        ],
        [
            "reauthRcsCookies",
            AdminDashboardOperations.reauthRcsCookies,
            { cookies: "  SID=raw-cookie; HSID=raw-cookie  " },
            RCS_REAUTH_COOKIES_STAGED_FIXTURE
        ],
        [
            "markAlertsAsRead",
            AdminDashboardOperations.markAlertsAsRead,
            { ids: [ADMIN_ALERT_FIXTURE.id] },
            MARK_ALERTS_READ_SUCCESS_FIXTURE
        ]
    ] as const;
    for (const [methodName, operation, input, response] of strictInputCases) {
        const calls: unknown[][] = [];
        const client = createAdminContractClient(async (...args) => {
            calls.push(args);
            return response;
        });
        const method = client[methodName] as (value: unknown) => Promise<unknown>;
        assert.equal(method.length, 1, methodName);
        const pending = method(input);
        assert.ok(pending instanceof Promise, `${methodName} returns a Promise`);
        assertDetachedEqual(await pending, response);
        assertPlainDataEqual(calls, [[operation.method, operation.path, input]]);
        assert.notEqual(calls[0]?.[2], input, `${methodName} sends a detached input snapshot`);

        let invalidTransportCalls = 0;
        const invalidClient = createAdminContractClient(async () => {
            invalidTransportCalls += 1;
            return response;
        });
        const invalidMethod = invalidClient[methodName] as (value: unknown) => Promise<unknown>;
        const error = await invalidMethod({ ...input, privateCanary: "PRIVATE_SIMPLE_WRAPPER_CANARY" }).catch(
            reason => reason as Error
        );
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, `${operation.name} input`);
        assert.equal(invalidTransportCalls, 0, `${methodName} rejects invalid input before transport`);
    }

    const synchronousFailure = new Error("transport failed synchronously");
    const throwingClient = createAdminContractClient((() => {
        throw synchronousFailure;
    }) as never);
    for (const [methodName, invoke] of [
        [
            "getEnvironment",
            () => {
                const method = throwingClient.getEnvironment;
                return method();
            }
        ],
        [
            "startFirebaseSetup",
            () => {
                const method = throwingClient.startFirebaseSetup;
                return method();
            }
        ],
        [
            "startRcsPairing",
            () => {
                const method = throwingClient.startRcsPairing;
                return method({ cookies: "SID=private-cookie" });
            }
        ],
        [
            "unpairRcs",
            () => {
                const method = throwingClient.unpairRcs;
                return method();
            }
        ],
        [
            "queryChats",
            () => {
                const method = throwingClient.queryChats;
                return method();
            }
        ]
    ] as const) {
        let pending: Promise<unknown> | undefined;
        assert.doesNotThrow(() => {
            pending = invoke();
        }, `${methodName} converts a synchronous transport throw into a rejection`);
        assert.ok(pending instanceof Promise);
        await assert.rejects(pending, reason => reason === synchronousFailure);
    }
});

test("typed client fails closed without reflecting incompatible backend data", async () => {
    const client = createAdminContractClient(async () => ({
        devices: [{ ...DEVICE_SUMMARY_FIXTURE, createdAt: "secret-canary" }]
    }));

    const error = await client.listDevices().catch(reason => reason as unknown);
    assert.ok(error instanceof AdminContractViolationError);
    assert.equal(error.operation, "list-devices");
    assert.equal(error.message, "The server returned an invalid response for list-devices");
    assert.equal(error.message.includes("secret-canary"), false);
});

test("browser client derives every migrated route from the descriptor map and validates its wire shape", async () => {
    const configSnapshotFixture = {
        authority: {
            generation: "33333333-3333-4333-8333-333333333333",
            revision: 7
        },
        config: SANITIZED_CONFIG_FIXTURE
    };
    const adminHealthFixture = {
        ready: true,
        state: "healthy" as const,
        services: { database: { ok: true } }
    };
    const credentialScopes: ["server:read"] = ["server:read"];
    const deviceCredentialFixture = {
        id: "11111111-1111-4111-8111-111111111111",
        deviceId: "22222222-2222-4222-8222-222222222222",
        name: "Dashboard test credential",
        scopes: credentialScopes,
        createdAt: 1_800_000_000_000,
        lastUsedAt: null,
        revokedAt: null
    };
    const listDeviceCredentialsFixture = { credentials: [deviceCredentialFixture] };
    const issueDeviceCredentialFixture = {
        credential: deviceCredentialFixture,
        token: `bbd_device_v1_${"A".repeat(43)}`
    };
    const revokeDeviceCredentialFixture = {
        revoked: true,
        deviceId: deviceCredentialFixture.deviceId,
        deviceRemoved: false
    };
    const responses = new Map<string, unknown>([
        [operationKey(AdminDashboardOperations.getConfig), SANITIZED_CONFIG_FIXTURE],
        [operationKey(AdminDashboardOperations.getConfigSnapshot), configSnapshotFixture],
        [operationKey(AdminDashboardOperations.updateConfig), SANITIZED_CONFIG_FIXTURE],
        [operationKey(AdminDashboardOperations.getAdminHealth), adminHealthFixture],
        [operationKey(AdminDashboardOperations.getEnvironment), ENVIRONMENT_INFO_FIXTURE],
        [operationKey(AdminDashboardOperations.getCapabilityMatrix), ADMIN_CAPABILITY_MATRIX_FIXTURE],
        [operationKey(AdminDashboardOperations.getRuntimeIdentity), RUNTIME_IDENTITY_DETECTED_FIXTURE],
        [operationKey(AdminDashboardOperations.getAutoStartStatus), AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE],
        [operationKey(AdminDashboardOperations.reconcileAutoStart), AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE],
        [operationKey(AdminDashboardOperations.getKeepAwakeStatus), KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE],
        [operationKey(AdminDashboardOperations.reconcileKeepAwake), KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE],
        [operationKey(AdminDashboardOperations.getFcmStatus), FCM_STATUS_CONFIGURED_FIXTURE],
        [operationKey(AdminDashboardOperations.getWebPushStatus), WEBPUSH_STATUS_CONFIGURED_FIXTURE],
        [operationKey(AdminDashboardOperations.getAttachmentCacheInfo), ATTACHMENT_CACHE_INFO_FIXTURE],
        [operationKey(AdminDashboardOperations.clearAttachmentCache), ATTACHMENT_CACHE_CLEAR_FIXTURE],
        [operationKey(AdminDashboardOperations.listDevices), LIST_DEVICES_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.removeDevice), { removed: DEVICE_SUMMARY_FIXTURE.id }],
        [operationKey(AdminDashboardOperations.listDeviceCredentials), listDeviceCredentialsFixture],
        [operationKey(AdminDashboardOperations.issueDeviceCredential), issueDeviceCredentialFixture],
        [operationKey(AdminDashboardOperations.revokeDeviceCredential), revokeDeviceCredentialFixture],
        [operationKey(AdminDashboardOperations.purgeDevices), PURGE_DEVICES_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.listContacts), CONTACTS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.queryContacts), CONTACTS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.contactPermissionStatus), CONTACT_PERMISSION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.requestContactPermission), CONTACT_PERMISSION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.listAlerts), LIST_ALERTS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.clearAlerts), CLEAR_ALERTS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.markAlertsAsRead), MARK_ALERTS_READ_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.clearLogs), CLEAR_LOGS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.sendTestNotification), SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getPermissions), PERMISSIONS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getPrivateApiRequirements), PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getPrivateApiStatus), PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE],
        [operationKey(AdminDashboardOperations.reinjectHelper), REINJECT_HELPER_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getTlsStatus), TLS_RUNTIME_STATUS_FALLBACK_FIXTURE],
        [operationKey(AdminDashboardOperations.issueLetsEncrypt), ISSUE_LETSENCRYPT_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getFindMyKeyStatus), FIND_MY_KEYS_STATUS_FIXTURE],
        [operationKey(AdminDashboardOperations.importFindMyKeys), FIND_MY_KEYS_IMPORT_FIXTURE],
        [operationKey(AdminDashboardOperations.getRcsStatus), RCS_STATUS_RUNNING_FIXTURE],
        [operationKey(AdminDashboardOperations.getRcsPairStatus), RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE],
        [operationKey(AdminDashboardOperations.startRcsPairing), RCS_PAIR_START_FIXTURE],
        [operationKey(AdminDashboardOperations.unpairRcs), RCS_UNPAIR_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.reauthRcsCookies), RCS_REAUTH_COOKIES_STAGED_FIXTURE],
        [operationKey(AdminDashboardOperations.runMessageBackupNow), MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE],
        [operationKey(AdminDashboardOperations.getMessageBackupStatus), MESSAGE_BACKUP_STATUS_FIXTURE],
        [
            operationKey(AdminDashboardOperations.testMessageBackupConnection),
            MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
        ],
        [operationKey(AdminDashboardOperations.listWebhooks), LIST_WEBHOOKS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.createWebhook), WEBHOOK_FIXTURE],
        [operationKey(AdminDashboardOperations.updateWebhook), UPDATED_WEBHOOK_FIXTURE],
        [operationKey(AdminDashboardOperations.deleteWebhook), DELETE_WEBHOOK_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.queryChats), QUERY_CHATS_RESULT_FIXTURE],
        [operationKey(AdminDashboardOperations.listScheduledMessages), LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.createScheduledMessage), SCHEDULED_MESSAGE_FIXTURE],
        [operationKey(AdminDashboardOperations.updateScheduledMessage), UPDATED_SCHEDULED_MESSAGE_FIXTURE],
        [operationKey(AdminDashboardOperations.deleteScheduledMessage), DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE],
        [
            operationKey(AdminDashboardOperations.deleteAllScheduledMessages),
            DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE
        ],
        [operationKey(AdminDashboardOperations.getStatisticsSnapshot), STATISTICS_SNAPSHOT_FIXTURE],
        [operationKey(AdminDashboardOperations.generateVapidKeys), GENERATE_VAPID_KEYS_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.setWebPushSubject), WEBPUSH_MUTATION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.disableWebPush), WEBPUSH_MUTATION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.setFcmServiceAccount), SET_FCM_SERVICE_ACCOUNT_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.clearFcmServiceAccount), FCM_MUTATION_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.setFcmOAuthClient), SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.startFirebaseSetup), START_FIREBASE_SETUP_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.getFirebaseSetupStatus), FIREBASE_SETUP_IDLE_FIXTURE],
        [operationKey(AdminDashboardOperations.getPublicIp), PUBLIC_IP_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.syncCloudflareDdns), CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE],
        [operationKey(AdminDashboardOperations.activateLan), ACTIVATE_LAN_SUCCESS_FIXTURE],
        [operationKey(AdminDashboardOperations.startZrok), START_ZROK_READY_FIXTURE]
    ]);
    assert.equal(responses.size, Object.keys(AdminDashboardOperations).length);

    const webhookId = "legacy.webhook_~-42";
    const deleteWebhookPath = AdminDashboardOperations.deleteWebhook.path.replace(":id", encodeURIComponent(webhookId));
    const updateWebhookPath = AdminDashboardOperations.updateWebhook.path.replace(
        ":id",
        encodeURIComponent(WEBHOOK_FIXTURE.id)
    );
    const deleteScheduledMessagePath = AdminDashboardOperations.deleteScheduledMessage.path.replace(
        ":id",
        encodeURIComponent(DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE.id)
    );
    const updateScheduledMessagePath = AdminDashboardOperations.updateScheduledMessage.path.replace(
        ":id",
        encodeURIComponent(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.id)
    );
    const calls: WireCall[] = [];
    // Record the wire text at call time: the real transports serialize the body synchronously too.
    const client = createAdminContractClient(async (...args) => {
        const [method, path] = args;
        calls.push({
            method,
            path,
            arity: args.length,
            ...(args.length === 3 ? { json: JSON.stringify(args[2]) } : {})
        });
        let routePath = path;
        if (path === deleteWebhookPath) routePath = AdminDashboardOperations.deleteWebhook.path;
        if (path === updateWebhookPath) routePath = AdminDashboardOperations.updateWebhook.path;
        if (path === updateScheduledMessagePath) {
            routePath = AdminDashboardOperations.updateScheduledMessage.path;
        }
        if (path === deleteScheduledMessagePath) {
            routePath = AdminDashboardOperations.deleteScheduledMessage.path;
        }
        const key = operationKey({ method, path: routePath });
        if (responses.has(key)) return responses.get(key);
        throw new Error("unexpected transport call");
    });
    const query = { addresses: ["person@example.test"] };
    const markRead = { ids: [ADMIN_ALERT_FIXTURE.id] };

    assertDetachedEqual(await client.getConfig(), SANITIZED_CONFIG_FIXTURE);
    assertDetachedEqual(await client.getConfigSnapshot(), configSnapshotFixture);
    assertDetachedEqual(await client.updateConfig(UPDATE_CONFIG_INPUT_FIXTURE), SANITIZED_CONFIG_FIXTURE);
    assertDetachedEqual(await client.getAdminHealth(), adminHealthFixture);
    assertDetachedEqual(await client.getEnvironment(), ENVIRONMENT_INFO_FIXTURE);
    assertDetachedEqual(await client.getCapabilityMatrix(), ADMIN_CAPABILITY_MATRIX_FIXTURE);
    assertDetachedEqual(await client.getRuntimeIdentity(), RUNTIME_IDENTITY_DETECTED_FIXTURE);
    assertDetachedEqual(await client.getAutoStartStatus(), AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);
    assertDetachedEqual(await client.reconcileAutoStart(), AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);
    assertDetachedEqual(await client.getKeepAwakeStatus(), KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE);
    assertDetachedEqual(await client.reconcileKeepAwake(), KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE);
    assertDetachedEqual(await client.getFcmStatus(), FCM_STATUS_CONFIGURED_FIXTURE);
    assertDetachedEqual(await client.getWebPushStatus(), WEBPUSH_STATUS_CONFIGURED_FIXTURE);
    assertDetachedEqual(await client.getAttachmentCacheInfo(), ATTACHMENT_CACHE_INFO_FIXTURE);
    assertDetachedEqual(await client.clearAttachmentCache(), ATTACHMENT_CACHE_CLEAR_FIXTURE);
    assertDetachedEqual(await client.listDevices(), LIST_DEVICES_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.removeDevice({ id: DEVICE_SUMMARY_FIXTURE.id }), {
        removed: DEVICE_SUMMARY_FIXTURE.id
    });
    assertDetachedEqual(await client.listDeviceCredentials(), listDeviceCredentialsFixture);
    assertDetachedEqual(
        await client.issueDeviceCredential({ name: " Dashboard test credential ", scopes: ["server:read"] }),
        issueDeviceCredentialFixture
    );
    assertDetachedEqual(
        await client.revokeDeviceCredential({ id: deviceCredentialFixture.id }),
        revokeDeviceCredentialFixture
    );
    assertDetachedEqual(await client.purgeDevices(), PURGE_DEVICES_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.listContacts(), CONTACTS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.queryContacts(query), CONTACTS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.contactPermissionStatus(), CONTACT_PERMISSION_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.requestContactPermission(), CONTACT_PERMISSION_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.listAlerts(), LIST_ALERTS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.clearAlerts(), CLEAR_ALERTS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.markAlertsAsRead(markRead), MARK_ALERTS_READ_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.clearLogs(), CLEAR_LOGS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.sendTestNotification(), SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.getPermissions(), PERMISSIONS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.getPrivateApiRequirements(), PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.getPrivateApiStatus(), PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE);
    assertDetachedEqual(await client.reinjectHelper(), REINJECT_HELPER_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.getTlsStatus(), TLS_RUNTIME_STATUS_FALLBACK_FIXTURE);
    assertDetachedEqual(
        await client.issueLetsEncrypt({
            email: "  owner@example.test  ",
            domain: "  bb.example.test  ",
            staging: true
        }),
        ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
    );
    assertDetachedEqual(await client.getFindMyKeyStatus(), FIND_MY_KEYS_STATUS_FIXTURE);
    assertDetachedEqual(
        await client.importFindMyKeys({ sourceDir: "/Users/example/findmy-key-extractor/keys" }),
        FIND_MY_KEYS_IMPORT_FIXTURE
    );
    assertDetachedEqual(await client.getRcsStatus(), RCS_STATUS_RUNNING_FIXTURE);
    assertDetachedEqual(await client.getRcsPairStatus(), RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE);
    assertDetachedEqual(
        await client.startRcsPairing({ cookies: "  SID=raw-pair-cookie; HSID=raw-pair-cookie  " }),
        RCS_PAIR_START_FIXTURE
    );
    assertDetachedEqual(await client.unpairRcs(), RCS_UNPAIR_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.runMessageBackupNow(), MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE);
    assertDetachedEqual(await client.getMessageBackupStatus(), MESSAGE_BACKUP_STATUS_FIXTURE);
    assertDetachedEqual(await client.testMessageBackupConnection(), MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.listWebhooks(), LIST_WEBHOOKS_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.createWebhook(CREATE_WEBHOOK_INPUT_FIXTURE), WEBHOOK_FIXTURE);
    assertDetachedEqual(await client.updateWebhook(UPDATE_WEBHOOK_INPUT_FIXTURE), UPDATED_WEBHOOK_FIXTURE);
    assertDetachedEqual(await client.deleteWebhook({ id: webhookId }), DELETE_WEBHOOK_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.queryChats(), QUERY_CHATS_RESULT_FIXTURE);
    assertDetachedEqual(await client.listScheduledMessages(), LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assertDetachedEqual(
        await client.createScheduledMessage(CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        SCHEDULED_MESSAGE_FIXTURE
    );
    assertDetachedEqual(
        await client.updateScheduledMessage(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        UPDATED_SCHEDULED_MESSAGE_FIXTURE
    );
    assertDetachedEqual(
        await client.deleteScheduledMessage(DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE
    );
    assertDetachedEqual(await client.deleteAllScheduledMessages(), DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assertDetachedEqual(
        await client.reauthRcsCookies({ cookies: "  SID=raw-cookie; HSID=raw-cookie  " }),
        RCS_REAUTH_COOKIES_STAGED_FIXTURE
    );
    assertDetachedEqual(await client.getStatisticsSnapshot("30-days"), STATISTICS_SNAPSHOT_FIXTURE);
    assertDetachedEqual(
        await client.generateVapidKeys("  mailto:push@example.test  "),
        GENERATE_VAPID_KEYS_SUCCESS_FIXTURE
    );
    assertDetachedEqual(
        await client.setWebPushSubject("  https://example.test/push  "),
        WEBPUSH_MUTATION_SUCCESS_FIXTURE
    );
    assertDetachedEqual(await client.disableWebPush(), WEBPUSH_MUTATION_SUCCESS_FIXTURE);
    const fcmAccount = {
        projectId: "example-firebase-project",
        clientEmail: "firebase@example.test",
        privateKey: "PRIVATE_INPUT_ONLY"
    };
    assertDetachedEqual(await client.setFcmServiceAccount(fcmAccount), SET_FCM_SERVICE_ACCOUNT_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.clearFcmServiceAccount(), FCM_MUTATION_SUCCESS_FIXTURE);
    assertDetachedEqual(
        await client.setFcmOAuthClient({ clientId: "  example-client  ", clientSecret: "  secret  " }),
        SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE
    );
    assertDetachedEqual(await client.startFirebaseSetup(), START_FIREBASE_SETUP_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.getFirebaseSetupStatus(), FIREBASE_SETUP_IDLE_FIXTURE);
    assertDetachedEqual(await client.getPublicIp(), PUBLIC_IP_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.syncCloudflareDdns(), CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE);
    assertDetachedEqual(await client.activateLan(), ACTIVATE_LAN_SUCCESS_FIXTURE);
    assertDetachedEqual(await client.startZrok(), START_ZROK_READY_FIXTURE);
    assert.deepEqual(calls, [
        expectedCall(AdminDashboardOperations.getConfig),
        expectedCall(AdminDashboardOperations.getConfigSnapshot),
        expectedCall(AdminDashboardOperations.updateConfig, UPDATE_CONFIG_INPUT_FIXTURE),
        expectedCall(AdminDashboardOperations.getAdminHealth),
        expectedCall(AdminDashboardOperations.getEnvironment),
        expectedCall(AdminDashboardOperations.getCapabilityMatrix),
        expectedCall(AdminDashboardOperations.getRuntimeIdentity),
        expectedCall(AdminDashboardOperations.getAutoStartStatus),
        expectedCall(AdminDashboardOperations.reconcileAutoStart, {}),
        expectedCall(AdminDashboardOperations.getKeepAwakeStatus),
        expectedCall(AdminDashboardOperations.reconcileKeepAwake, {}),
        expectedCall(AdminDashboardOperations.getFcmStatus),
        expectedCall(AdminDashboardOperations.getWebPushStatus),
        expectedCall(AdminDashboardOperations.getAttachmentCacheInfo),
        expectedCall(AdminDashboardOperations.clearAttachmentCache),
        expectedCall(AdminDashboardOperations.listDevices),
        expectedCall(AdminDashboardOperations.removeDevice, { id: DEVICE_SUMMARY_FIXTURE.id }),
        expectedCall(AdminDashboardOperations.listDeviceCredentials),
        expectedCall(AdminDashboardOperations.issueDeviceCredential, {
            name: "Dashboard test credential",
            scopes: ["server:read"]
        }),
        expectedCall(AdminDashboardOperations.revokeDeviceCredential, {
            id: deviceCredentialFixture.id
        }),
        expectedCall(AdminDashboardOperations.purgeDevices),
        expectedCall(AdminDashboardOperations.listContacts),
        expectedCall(AdminDashboardOperations.queryContacts, query),
        expectedCall(AdminDashboardOperations.contactPermissionStatus),
        expectedCall(AdminDashboardOperations.requestContactPermission),
        expectedCall(AdminDashboardOperations.listAlerts),
        expectedCall(AdminDashboardOperations.clearAlerts),
        expectedCall(AdminDashboardOperations.markAlertsAsRead, markRead),
        expectedCall(AdminDashboardOperations.clearLogs),
        expectedCall(AdminDashboardOperations.sendTestNotification),
        expectedCall(AdminDashboardOperations.getPermissions),
        expectedCall(AdminDashboardOperations.getPrivateApiRequirements),
        expectedCall(AdminDashboardOperations.getPrivateApiStatus),
        expectedCall(AdminDashboardOperations.reinjectHelper, {}),
        expectedCall(AdminDashboardOperations.getTlsStatus),
        expectedCall(AdminDashboardOperations.issueLetsEncrypt, {
            email: "owner@example.test",
            domain: "bb.example.test",
            staging: true
        }),
        expectedCall(AdminDashboardOperations.getFindMyKeyStatus),
        expectedCall(AdminDashboardOperations.importFindMyKeys, {
            sourceDir: "/Users/example/findmy-key-extractor/keys"
        }),
        expectedCall(AdminDashboardOperations.getRcsStatus),
        expectedCall(AdminDashboardOperations.getRcsPairStatus),
        expectedCall(AdminDashboardOperations.startRcsPairing, {
            cookies: "  SID=raw-pair-cookie; HSID=raw-pair-cookie  "
        }),
        expectedCall(AdminDashboardOperations.unpairRcs),
        expectedCall(AdminDashboardOperations.runMessageBackupNow),
        expectedCall(AdminDashboardOperations.getMessageBackupStatus),
        expectedCall(AdminDashboardOperations.testMessageBackupConnection),
        expectedCall(AdminDashboardOperations.listWebhooks),
        expectedCall(AdminDashboardOperations.createWebhook, CREATE_WEBHOOK_INPUT_FIXTURE),
        {
            method: AdminDashboardOperations.updateWebhook.method,
            path: updateWebhookPath,
            body: { events: [...(UPDATE_WEBHOOK_INPUT_FIXTURE.events ?? [])] }
        },
        {
            method: AdminDashboardOperations.deleteWebhook.method,
            path: deleteWebhookPath
        },
        expectedCall(AdminDashboardOperations.queryChats, QUERY_CHATS_INPUT_FIXTURE),
        expectedCall(AdminDashboardOperations.listScheduledMessages),
        expectedCall(AdminDashboardOperations.createScheduledMessage, CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        {
            method: AdminDashboardOperations.updateScheduledMessage.method,
            path: updateScheduledMessagePath,
            body: { text: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.text }
        },
        {
            method: AdminDashboardOperations.deleteScheduledMessage.method,
            path: deleteScheduledMessagePath
        },
        expectedCall(AdminDashboardOperations.deleteAllScheduledMessages),
        expectedCall(AdminDashboardOperations.reauthRcsCookies, {
            cookies: "  SID=raw-cookie; HSID=raw-cookie  "
        }),
        expectedCall(AdminDashboardOperations.getStatisticsSnapshot, { range: "30-days" }),
        expectedCall(AdminDashboardOperations.generateVapidKeys, { subject: "mailto:push@example.test" }),
        expectedCall(AdminDashboardOperations.setWebPushSubject, { subject: "https://example.test/push" }),
        expectedCall(AdminDashboardOperations.disableWebPush),
        expectedCall(AdminDashboardOperations.setFcmServiceAccount, fcmAccount),
        expectedCall(AdminDashboardOperations.clearFcmServiceAccount),
        expectedCall(AdminDashboardOperations.setFcmOAuthClient, {
            clientId: "example-client",
            clientSecret: "secret"
        }),
        expectedCall(AdminDashboardOperations.startFirebaseSetup, {}),
        expectedCall(AdminDashboardOperations.getFirebaseSetupStatus),
        expectedCall(AdminDashboardOperations.getPublicIp),
        expectedCall(AdminDashboardOperations.syncCloudflareDdns, {}),
        expectedCall(AdminDashboardOperations.activateLan, {}),
        expectedCall(AdminDashboardOperations.startZrok, {})
    ].map(wireCall));
});

test("statistics snapshots are exact, relational, detached, and non-reflective", async () => {
    for (const range of STATS_RANGES) {
        assert.deepEqual(StatisticsSnapshotInputSchema.parse({ range }), { range });
        const result = {
            ...STATISTICS_SNAPSHOT_FIXTURE,
            range,
            after: range === "all-time" ? null : Number.MAX_SAFE_INTEGER
        };
        assert.deepEqual(StatisticsSnapshotResultSchema.parse(result), result);
        assertDetachedEqual(await createAdminContractClient(async () => result).getStatisticsSnapshot(range), result);
    }
    for (const input of [
        {},
        { range: "week" },
        { range: 7 },
        { range: "today", privateCanary: "PRIVATE_STATS_INPUT_CANARY" }
    ]) {
        assert.equal(StatisticsSnapshotInputSchema.safeParse(input).success, false);
    }
    let invalidInputCalls = 0;
    const invalidInputClient = createAdminContractClient(async () => {
        invalidInputCalls += 1;
        return STATISTICS_SNAPSHOT_FIXTURE;
    });
    for (const range of ["week", 7, null, { range: "today" }]) {
        const error = await invalidInputClient.getStatisticsSnapshot(range as never).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "get-statistics-snapshot input");
        assert.doesNotMatch(error.message, /week|PRIVATE_STATS/);
    }
    assert.equal(invalidInputCalls, 0, "invalid statistics ranges are rejected before transport");

    const emptyNames = { ...STATISTICS_SNAPSHOT_FIXTURE, topGroup: "", bestFriend: "" };
    const maximumNames = {
        ...STATISTICS_SNAPSHOT_FIXTURE,
        topGroup: "g".repeat(2_048),
        bestFriend: "f".repeat(2_048)
    };
    assert.deepEqual(StatisticsSnapshotResultSchema.parse(emptyNames), emptyNames);
    assert.deepEqual(StatisticsSnapshotResultSchema.parse(maximumNames), maximumNames);

    const invalidResults: unknown[] = [
        { ...STATISTICS_SNAPSHOT_FIXTURE, range: "all-time", after: 1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, after: null },
        { ...STATISTICS_SNAPSHOT_FIXTURE, after: -1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, after: Number.MAX_SAFE_INTEGER + 1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, after: 1.5 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, messageCount: -1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, chatCount: 1.5 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, handleCount: -1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, attachmentCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, imageCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, videoCount: 1.5 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, locationCount: -1 },
        { ...STATISTICS_SNAPSHOT_FIXTURE, topGroup: "g".repeat(2_049) },
        { ...STATISTICS_SNAPSHOT_FIXTURE, bestFriend: "f".repeat(2_049) },
        { ...STATISTICS_SNAPSHOT_FIXTURE, privateCanary: "PRIVATE_STATS_OUTPUT_CANARY" }
    ];
    for (const result of invalidResults) {
        assert.equal(StatisticsSnapshotResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .getStatisticsSnapshot("30-days")
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "get-statistics-snapshot");
        assert.equal(error.message, "The server returned an invalid response for get-statistics-snapshot");
        assert.doesNotMatch(error.message, /PRIVATE_STATS/);
    }

    const mismatch = await createAdminContractClient(async () => ({
        ...STATISTICS_SNAPSHOT_FIXTURE,
        range: "today"
    }))
        .getStatisticsSnapshot("30-days")
        .catch(reason => reason as Error);
    assert.ok(mismatch instanceof AdminContractViolationError);

    const mutable = { ...STATISTICS_SNAPSHOT_FIXTURE };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return mutable;
    });
    const snapshot = await client.getStatisticsSnapshot("30-days");
    mutable.topGroup = "changed-after-validation";
    assertDetachedEqual(snapshot, STATISTICS_SNAPSHOT_FIXTURE);
    assertPlainDataEqual(calls, [expectedCall(AdminDashboardOperations.getStatisticsSnapshot, { range: "30-days" })]);

    let getterReads = 0;
    const accessor = Object.defineProperty({ ...STATISTICS_SNAPSHOT_FIXTURE }, "topGroup", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_STATS_ACCESSOR_CANARY";
        }
    });
    const nonEnumerable = { ...STATISTICS_SNAPSHOT_FIXTURE };
    Object.defineProperty(nonEnumerable, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_STATS_NONENUMERABLE_CANARY"
    });
    const symbol = { ...STATISTICS_SNAPSHOT_FIXTURE, [Symbol("PRIVATE_STATS_SYMBOL_CANARY")]: true };
    const customPrototype = Object.assign(
        Object.create({ privateCanary: "PRIVATE_STATS_PROTOTYPE_CANARY" }),
        STATISTICS_SNAPSHOT_FIXTURE
    );
    const proxy = new Proxy(
        { ...STATISTICS_SNAPSHOT_FIXTURE },
        {
            ownKeys() {
                throw new Error("PRIVATE_STATS_PROXY_CANARY");
            }
        }
    );
    for (const value of [accessor, nonEnumerable, symbol, customPrototype, proxy]) {
        const error = await createAdminContractClient(async () => value)
            .getStatisticsSnapshot("30-days")
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "get-statistics-snapshot");
        assert.equal(error.message, "The server returned an invalid response for get-statistics-snapshot");
        assert.doesNotMatch(error.message, /PRIVATE_STATS/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects statistics accessors without evaluating them");
});

test("RCS pairing is exact, relational, bounded, detached, and non-reflective", async () => {
    assert.deepEqual(RcsPairStatusInputSchema.parse({}), {});
    assert.equal(
        RcsPairStatusInputSchema.safeParse({ privateCanary: "PRIVATE_RCS_PAIR_STATUS_INPUT_CANARY" }).success,
        false
    );

    const stateOnly = ["idle", "awaiting_cookies", "pairing", "paired"] as const;
    for (const state of stateOnly) {
        const result = { state };
        assert.deepEqual(RcsPairStatusResultSchema.parse(result), result);
        assertDetachedEqual(await createAdminContractClient(async () => result).getRcsPairStatus(), result);
        assert.deepEqual(RcsPairStartResultSchema.parse({ started: true, ...result }), { started: true, ...result });
    }

    for (const result of [
        RCS_PAIR_STATUS_DISABLED_FIXTURE,
        RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE,
        RCS_PAIR_STATUS_FAILED_FIXTURE,
        RCS_PAIR_STATUS_UNREACHABLE_FIXTURE
    ]) {
        assert.deepEqual(RcsPairStatusResultSchema.parse(result), result);
        assertDetachedEqual(await createAdminContractClient(async () => result).getRcsPairStatus(), result);
    }
    assert.equal(
        "error" in RCS_PAIR_STATUS_FAILED_FIXTURE ? RCS_PAIR_STATUS_FAILED_FIXTURE.error : undefined,
        RCS_PAIRING_FAILURE_MESSAGE
    );
    assert.equal(
        "error" in RCS_PAIR_STATUS_UNREACHABLE_FIXTURE ? RCS_PAIR_STATUS_UNREACHABLE_FIXTURE.error : undefined,
        RCS_STATUS_UNREACHABLE_MESSAGE
    );
    assert.deepEqual(RcsPairStartResultSchema.parse(RCS_PAIR_START_FIXTURE), RCS_PAIR_START_FIXTURE);

    const invalidStatusResults: unknown[] = [
        { state: "awaiting_emoji" },
        { state: "awaiting_emoji", emoji: "not emoji" },
        { state: "failed" },
        { state: "failed", error: "PRIVATE_RCS_PAIR_ERROR_CANARY" },
        { state: "failed", error: RCS_PAIRING_FAILURE_MESSAGE, emoji: "🍕" },
        { state: "unreachable", error: "PRIVATE_RCS_PAIR_UNREACHABLE_CANARY" },
        { state: "disabled", error: RCS_PAIRING_FAILURE_MESSAGE },
        { state: "private-state" },
        { state: "idle", privateCanary: "PRIVATE_RCS_PAIR_OUTPUT_CANARY" }
    ];
    for (const result of invalidStatusResults) {
        assert.equal(RcsPairStatusResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .getRcsPairStatus()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-pair-status");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_PAIR/);
    }

    for (const result of [
        { ...RCS_PAIR_START_FIXTURE, started: false },
        { started: true, ...RCS_PAIR_STATUS_DISABLED_FIXTURE },
        { started: true, ...RCS_PAIR_STATUS_UNREACHABLE_FIXTURE },
        { started: true, state: "failed" },
        { ...RCS_PAIR_START_FIXTURE, privateCanary: "PRIVATE_RCS_PAIR_START_OUTPUT_CANARY" }
    ]) {
        assert.equal(RcsPairStartResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .startRcsPairing({ cookies: "SID=private-cookie" })
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-pair-start");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_PAIR/);
    }

    const rawCookies = "  SID=PRIVATE_RCS_PAIR_COOKIE; HSID=raw  ";
    const maximumCookies = "x".repeat(RCS_REAUTH_COOKIES_MAX_LENGTH);
    for (const input of [{ cookies: rawCookies }, { cookies: maximumCookies }]) {
        assert.deepEqual(RcsPairStartInputSchema.parse(input), input, "pair cookies are never trimmed");
    }
    for (const input of [
        { cookies: "" },
        { cookies: "   " },
        { cookies: `${maximumCookies}x` },
        { cookies: 42 },
        { cookies: rawCookies, privateCanary: "PRIVATE_RCS_PAIR_INPUT_EXTRA_CANARY" }
    ]) {
        assert.equal(RcsPairStartInputSchema.safeParse(input).success, false);
    }

    let inputGetterReads = 0;
    const accessorInput = Object.defineProperty({}, "cookies", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return rawCookies;
        }
    });
    const inputWithSymbol = { cookies: rawCookies, [Symbol("PRIVATE_RCS_PAIR_INPUT_SYMBOL_CANARY")]: true };
    const inputWithNonEnumerable = { cookies: rawCookies };
    Object.defineProperty(inputWithNonEnumerable, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_RCS_PAIR_INPUT_NONENUMERABLE_CANARY"
    });
    const inputWithPrototype = Object.assign(
        Object.create({ privateCanary: "PRIVATE_RCS_PAIR_INPUT_PROTOTYPE_CANARY" }),
        { cookies: rawCookies }
    );
    let transportCalls = 0;
    const rejectingClient = createAdminContractClient(async () => {
        transportCalls += 1;
        return RCS_PAIR_START_FIXTURE;
    });
    for (const input of [
        accessorInput,
        new Proxy(
            { cookies: rawCookies },
            {
                ownKeys() {
                    throw new Error("PRIVATE_RCS_PAIR_INPUT_PROXY_CANARY");
                }
            }
        ),
        inputWithSymbol,
        inputWithNonEnumerable,
        inputWithPrototype,
        { cookies: rawCookies, privateCanary: "PRIVATE_RCS_PAIR_INPUT_EXTRA_CANARY" },
        { cookies: `${maximumCookies}x` }
    ]) {
        const error = await rejectingClient.startRcsPairing(input as never).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-pair-start input");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_PAIR/);
    }
    assert.equal(inputGetterReads, 0, "the browser boundary rejects pair-cookie accessors without evaluating them");
    assert.equal(transportCalls, 0, "invalid pair-cookie inputs are rejected before transport");

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({}, "state", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return "paired";
        }
    });
    const outputWithSymbol = { state: "paired", [Symbol("PRIVATE_RCS_PAIR_OUTPUT_SYMBOL_CANARY")]: true };
    const outputWithNonEnumerable = { state: "paired" };
    Object.defineProperty(outputWithNonEnumerable, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_RCS_PAIR_OUTPUT_NONENUMERABLE_CANARY"
    });
    const outputWithPrototype = Object.assign(
        Object.create({ privateCanary: "PRIVATE_RCS_PAIR_OUTPUT_PROTOTYPE_CANARY" }),
        { state: "paired" }
    );
    for (const output of [
        accessorOutput,
        new Proxy(
            { state: "paired" },
            {
                ownKeys() {
                    throw new Error("PRIVATE_RCS_PAIR_OUTPUT_PROXY_CANARY");
                }
            }
        ),
        outputWithSymbol,
        outputWithNonEnumerable,
        outputWithPrototype
    ]) {
        const error = await createAdminContractClient(async () => output)
            .getRcsPairStatus()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-pair-status");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_PAIR/);
    }
    assert.equal(outputGetterReads, 0, "the browser boundary rejects pair-status accessors without evaluating them");

    const mutableInput = { cookies: rawCookies };
    const mutableOutput = { ...RCS_PAIR_START_FIXTURE };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, body });
        return mutableOutput;
    });
    const snapshot = await client.startRcsPairing(mutableInput);
    mutableInput.cookies = "PRIVATE_RCS_PAIR_CHANGED_INPUT";
    mutableOutput.state = "paired";
    assertDetachedEqual(snapshot, RCS_PAIR_START_FIXTURE);
    assertPlainDataEqual(calls, [expectedCall(AdminDashboardOperations.startRcsPairing, { cookies: rawCookies })]);
    assert.notEqual(calls[0]?.body, mutableInput, "pair cookies cross transport as a detached snapshot");
});

test("RCS status is an exact detached state union with browser/server validation parity", async () => {
    const browserAcceptsStatus = async (value: unknown): Promise<boolean> =>
        await createAdminContractClient(async () => value)
            .getRcsStatus()
            .then(
                () => true,
                () => false
            );

    assert.deepEqual(RcsStatusInputSchema.parse({}), {});
    assert.equal(RcsStatusInputSchema.safeParse({ privateCanary: "PRIVATE_RCS_INPUT_CANARY" }).success, false);

    const fixtures = [
        RCS_STATUS_UNAVAILABLE_FIXTURE,
        RCS_STATUS_DISABLED_FIXTURE,
        RCS_STATUS_STARTING_FIXTURE,
        RCS_STATUS_LAUNCH_FAILED_FIXTURE,
        RCS_STATUS_RUNNING_FIXTURE,
        RCS_STATUS_UNREACHABLE_FIXTURE
    ];
    for (const fixture of fixtures) {
        assert.deepEqual(RcsStatusResultSchema.parse(fixture), fixture);
    }
    assert.ok("error" in RCS_STATUS_LAUNCH_FAILED_FIXTURE);
    assert.ok("error" in RCS_STATUS_UNREACHABLE_FIXTURE);
    assert.equal(RCS_STATUS_LAUNCH_FAILED_FIXTURE.error, RCS_STATUS_LAUNCH_FAILED_MESSAGE);
    assert.equal(RCS_STATUS_UNREACHABLE_FIXTURE.error, RCS_STATUS_UNREACHABLE_MESSAGE);

    const statusShapes: ReadonlyArray<{ name: string; value: Record<string, unknown> }> = [
        { name: "unavailable", value: { state: "unavailable" } },
        { name: "disabled", value: { state: "disabled" } },
        { name: "starting", value: { state: "starting" } },
        {
            name: "launch-failed",
            value: { state: "failed", error: RCS_STATUS_LAUNCH_FAILED_MESSAGE }
        },
        {
            name: "unreachable",
            value: { state: "unreachable", error: RCS_STATUS_UNREACHABLE_MESSAGE }
        },
        {
            name: "running",
            value: {
                state: "paired",
                phoneID: "pixel-9",
                lastPhoneResponse: "2026-08-05T12:34:56Z",
                phoneResponding: true,
                browserActive: true
            }
        },
        {
            name: "live-failed",
            value: {
                state: "failed",
                phoneID: "pixel-9",
                lastPhoneResponse: "2026-08-05T12:34:56Z",
                phoneResponding: true,
                browserActive: true
            }
        }
    ];
    for (let flags = 0; flags < 32; flags += 1) {
        const flagValues = {
            available: Boolean(flags & 16),
            enabled: Boolean(flags & 8),
            running: Boolean(flags & 4),
            paired: Boolean(flags & 2),
            connected: Boolean(flags & 1)
        };
        for (const { name, value } of statusShapes) {
            const result = { ...flagValues, ...value };
            assert.equal(
                await browserAcceptsStatus(result),
                RcsStatusResultSchema.safeParse(result).success,
                `browser/server RCS status parity for ${name} flags ${flags.toString(2).padStart(5, "0")}`
            );
        }
    }
    const nonStringState = { ...RCS_STATUS_RUNNING_FIXTURE, state: 42 };
    assert.equal(RcsStatusResultSchema.safeParse(nonStringState).success, false);
    assert.equal(await browserAcceptsStatus(nonStringState), false);

    const disconnectedWithNoPhone = {
        ...RCS_STATUS_RUNNING_FIXTURE,
        paired: false,
        connected: false,
        state: "idle" as const,
        phoneID: "",
        lastPhoneResponse: ""
    };
    const validCalendarStatuses = [
        { ...RCS_STATUS_RUNNING_FIXTURE, lastPhoneResponse: "2028-02-29T12:34:56Z" },
        { ...RCS_STATUS_RUNNING_FIXTURE, lastPhoneResponse: "2028-02-29T12:34:56+03:15" }
    ];
    for (const accepted of [RCS_STATUS_RUNNING_FIXTURE, disconnectedWithNoPhone, ...validCalendarStatuses]) {
        assert.deepEqual(RcsStatusResultSchema.parse(accepted), accepted);
        assertDetachedEqual(await createAdminContractClient(async () => accepted).getRcsStatus(), accepted);
    }

    const impossibleCalendarStatus = {
        ...RCS_STATUS_RUNNING_FIXTURE,
        lastPhoneResponse: "2026-02-31T12:34:56Z"
    };
    assert.deepEqual(
        {
            zod: RcsStatusResultSchema.safeParse(impossibleCalendarStatus).success,
            browser: await createAdminContractClient(async () => impossibleCalendarStatus)
                .getRcsStatus()
                .then(
                    () => true,
                    () => false
                )
        },
        { zod: false, browser: false }
    );

    const invalidRelations = [
        { ...RCS_STATUS_RUNNING_FIXTURE, paired: false },
        { ...RCS_STATUS_RUNNING_FIXTURE, phoneID: "" }
    ];
    const browserAccepted: boolean[] = [];
    for (const result of invalidRelations) {
        browserAccepted.push(
            await createAdminContractClient(async () => result)
                .getRcsStatus()
                .then(
                    () => true,
                    () => false
                )
        );
    }
    assert.deepEqual(
        {
            zod: invalidRelations.map(result => RcsStatusResultSchema.safeParse(result).success),
            browser: browserAccepted
        },
        { zod: [false, false], browser: [false, false] }
    );

    const privateCanary = "/Users/alice/private/rcs.log?token=RCS_STATUS_CANARY";
    const invalidResults: unknown[] = [
        { ...RCS_STATUS_STARTING_FIXTURE, state: "failed" },
        { ...RCS_STATUS_LAUNCH_FAILED_FIXTURE, error: privateCanary },
        { ...RCS_STATUS_UNREACHABLE_FIXTURE, running: false },
        { ...RCS_STATUS_RUNNING_FIXTURE, phoneID: privateCanary },
        { ...RCS_STATUS_RUNNING_FIXTURE, lastPhoneResponse: "not-a-timestamp" },
        { ...RCS_STATUS_RUNNING_FIXTURE, privateCanary }
    ];
    for (const result of invalidResults) {
        assert.equal(RcsStatusResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .getRcsStatus()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-status");
        assert.equal(error.message, "The server returned an invalid response for rcs-status");
        assert.equal(error.message.includes(privateCanary), false);
    }

    const mutable = { ...RCS_STATUS_RUNNING_FIXTURE };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return mutable;
    });
    const snapshot = await client.getRcsStatus();
    assert.ok("phoneID" in mutable);
    mutable.phoneID = "changed-after-validation";
    assertDetachedEqual(snapshot, RCS_STATUS_RUNNING_FIXTURE);
    assert.deepEqual(calls, [expectedCall(AdminDashboardOperations.getRcsStatus)]);

    let getterReads = 0;
    const accessorStatus = Object.defineProperty(
        {
            available: true,
            enabled: true,
            running: false,
            paired: false,
            connected: false,
            state: "failed"
        },
        "error",
        {
            enumerable: true,
            get() {
                getterReads += 1;
                return RCS_STATUS_LAUNCH_FAILED_MESSAGE;
            }
        }
    );
    const accessorError = await createAdminContractClient(async () => accessorStatus)
        .getRcsStatus()
        .catch(reason => reason as Error);
    assert.ok(accessorError instanceof AdminContractViolationError);
    assert.equal(accessorError.operation, "rcs-status");
    assert.equal(getterReads, 0, "the browser boundary rejects RCS status accessors without evaluating them");
});

test("RCS browser guards preserve every standalone state, key, and cookie rule", async () => {
    const browserAcceptsStatus = async (value: unknown): Promise<boolean> =>
        await createAdminContractClient(async () => value)
            .getRcsStatus()
            .then(
                () => true,
                () => false
            );
    const browserAcceptsPairStatus = async (value: unknown): Promise<boolean> =>
        await createAdminContractClient(async () => value)
            .getRcsPairStatus()
            .then(
                () => true,
                () => false
            );
    const browserAcceptsPairStart = async (value: unknown): Promise<boolean> =>
        await createAdminContractClient(async () => value)
            .startRcsPairing({ cookies: "SID=pair-input" })
            .then(
                () => true,
                () => false
            );

    const acceptedStatuses: unknown[] = [
        RCS_STATUS_UNAVAILABLE_FIXTURE,
        RCS_STATUS_DISABLED_FIXTURE,
        RCS_STATUS_STARTING_FIXTURE,
        RCS_STATUS_LAUNCH_FAILED_FIXTURE,
        RCS_STATUS_RUNNING_FIXTURE,
        RCS_STATUS_UNREACHABLE_FIXTURE,
        {
            ...RCS_STATUS_RUNNING_FIXTURE,
            paired: false,
            connected: false,
            state: "idle",
            phoneID: "",
            lastPhoneResponse: "",
            phoneResponding: false,
            browserActive: false
        }
    ];
    for (const accepted of acceptedStatuses) {
        assert.equal(RcsStatusResultSchema.safeParse(accepted).success, true);
        assert.equal(await browserAcceptsStatus(accepted), true);
        for (const key of Object.keys(accepted as Record<string, unknown>)) {
            const missing = { ...(accepted as Record<string, unknown>) };
            delete missing[key];
            assert.equal(RcsStatusResultSchema.safeParse(missing).success, false, `Zod requires RCS status ${key}`);
            assert.equal(await browserAcceptsStatus(missing), false, `browser requires RCS status ${key}`);
        }
    }

    for (const key of [
        "available",
        "enabled",
        "running",
        "paired",
        "connected",
        "phoneResponding",
        "browserActive"
    ] as const) {
        const wrongType = { ...RCS_STATUS_RUNNING_FIXTURE, [key]: "true" };
        assert.equal(RcsStatusResultSchema.safeParse(wrongType).success, false, `Zod types RCS status ${key}`);
        assert.equal(await browserAcceptsStatus(wrongType), false, `browser types RCS status ${key}`);
    }

    const acceptedPairStatuses: unknown[] = [
        ...["idle", "awaiting_cookies", "pairing", "paired"].map(state => ({ state })),
        RCS_PAIR_STATUS_DISABLED_FIXTURE,
        RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE,
        RCS_PAIR_STATUS_FAILED_FIXTURE,
        RCS_PAIR_STATUS_UNREACHABLE_FIXTURE
    ];
    for (const accepted of acceptedPairStatuses) {
        assert.equal(RcsPairStatusResultSchema.safeParse(accepted).success, true);
        assert.equal(await browserAcceptsPairStatus(accepted), true);
        for (const key of Object.keys(accepted as Record<string, unknown>)) {
            const missing = { ...(accepted as Record<string, unknown>) };
            delete missing[key];
            assert.equal(
                RcsPairStatusResultSchema.safeParse(missing).success,
                false,
                `Zod requires pair status ${key}`
            );
            assert.equal(await browserAcceptsPairStatus(missing), false, `browser requires pair status ${key}`);
        }
    }

    const acceptedPairStarts: unknown[] = [
        ...["idle", "awaiting_cookies", "pairing", "paired"].map(state => ({ started: true, state })),
        { started: true, state: "awaiting_emoji", emoji: "🍕" },
        { started: true, state: "failed", error: RCS_PAIRING_FAILURE_MESSAGE }
    ];
    for (const accepted of acceptedPairStarts) {
        assert.equal(RcsPairStartResultSchema.safeParse(accepted).success, true);
        assert.equal(await browserAcceptsPairStart(accepted), true);
        for (const key of Object.keys(accepted as Record<string, unknown>)) {
            const missing = { ...(accepted as Record<string, unknown>) };
            delete missing[key];
            assert.equal(RcsPairStartResultSchema.safeParse(missing).success, false, `Zod requires pair start ${key}`);
            assert.equal(await browserAcceptsPairStart(missing), false, `browser requires pair start ${key}`);
        }
    }

    const maximumCookies = "x".repeat(RCS_REAUTH_COOKIES_MAX_LENGTH);
    const cookieCases: ReadonlyArray<{
        input: unknown;
        pair: boolean;
        reauth: boolean;
        name: string;
    }> = [
        { name: "nonempty", input: { cookies: "x" }, pair: true, reauth: true },
        { name: "all-whitespace", input: { cookies: "   " }, pair: false, reauth: true },
        { name: "maximum", input: { cookies: maximumCookies }, pair: true, reauth: true },
        { name: "missing", input: {}, pair: false, reauth: false },
        { name: "empty", input: { cookies: "" }, pair: false, reauth: false },
        { name: "oversized", input: { cookies: `${maximumCookies}x` }, pair: false, reauth: false },
        { name: "wrong-type", input: { cookies: 42 }, pair: false, reauth: false },
        { name: "extra-key", input: { cookies: "x", privateCanary: true }, pair: false, reauth: false }
    ];
    for (const { input, pair, reauth, name } of cookieCases) {
        const pairClient = createAdminContractClient(async () => RCS_PAIR_START_FIXTURE);
        const reauthClient = createAdminContractClient(async () => RCS_REAUTH_COOKIES_APPLIED_FIXTURE);
        assert.equal(RcsPairStartInputSchema.safeParse(input).success, pair, `Zod pair cookie ${name}`);
        assert.equal(
            await pairClient.startRcsPairing(input as never).then(
                () => true,
                () => false
            ),
            pair,
            `browser pair cookie ${name}`
        );
        assert.equal(RcsReauthCookiesInputSchema.safeParse(input).success, reauth, `Zod reauth cookie ${name}`);
        assert.equal(
            await reauthClient.reauthRcsCookies(input as never).then(
                () => true,
                () => false
            ),
            reauth,
            `browser reauth cookie ${name}`
        );
    }
});

test("RCS unpair is exact, relational, detached, and non-reflective", async () => {
    assert.deepEqual(RcsUnpairInputSchema.parse({}), {});
    assert.equal(RcsUnpairInputSchema.safeParse({ privateCanary: "PRIVATE_RCS_UNPAIR_INPUT_CANARY" }).success, false);

    for (const resumed of [false, true]) {
        for (const databaseCleared of [false, true]) {
            for (const mediaCleared of [false, true]) {
                const result = {
                    unpaired: true as const,
                    quiesced: true as const,
                    resumed,
                    localDataCleared: databaseCleared && mediaCleared,
                    databaseCleared,
                    mediaCleared
                };
                assert.deepEqual(RcsUnpairResultSchema.parse(result), result);
                const calls: unknown[][] = [];
                const client = createAdminContractClient(async (...args) => {
                    calls.push(args);
                    return result;
                });
                assertDetachedEqual(await client.unpairRcs(), result);
                assert.deepEqual(calls, [
                    [AdminDashboardOperations.unpairRcs.method, AdminDashboardOperations.unpairRcs.path]
                ]);
            }
        }
    }

    const malformedResults: unknown[] = [
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, unpaired: false },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, quiesced: false },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, resumed: "true" },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, databaseCleared: "true" },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, mediaCleared: "true" },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, localDataCleared: "true" },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, localDataCleared: false },
        {
            ...RCS_UNPAIR_SUCCESS_FIXTURE,
            localDataCleared: true,
            databaseCleared: false
        },
        { ...RCS_UNPAIR_SUCCESS_FIXTURE, privatePath: "PRIVATE_RCS_UNPAIR_RESULT_CANARY" }
    ];
    for (const result of malformedResults) {
        assert.equal(RcsUnpairResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .unpairRcs()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-unpair");
        assert.equal(error.message, "The server returned an invalid response for rcs-unpair");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_UNPAIR/);
    }

    let getterReads = 0;
    const accessorResult = Object.defineProperty(
        {
            unpaired: true,
            quiesced: true,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        },
        "resumed",
        {
            enumerable: true,
            get() {
                getterReads += 1;
                return true;
            }
        }
    );
    const nonEnumerable = { ...RCS_UNPAIR_SUCCESS_FIXTURE };
    Object.defineProperty(nonEnumerable, "privatePath", {
        enumerable: false,
        value: "PRIVATE_RCS_UNPAIR_NONENUMERABLE_CANARY"
    });
    const symbol = { ...RCS_UNPAIR_SUCCESS_FIXTURE, [Symbol("PRIVATE_RCS_UNPAIR_SYMBOL_CANARY")]: true };
    const customPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_RCS_UNPAIR_PROTOTYPE_CANARY" }),
        RCS_UNPAIR_SUCCESS_FIXTURE
    );
    for (const hostile of [
        accessorResult,
        new Proxy(
            { ...RCS_UNPAIR_SUCCESS_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_RCS_UNPAIR_PROXY_CANARY");
                }
            }
        ),
        nonEnumerable,
        symbol,
        customPrototype
    ]) {
        const error = await createAdminContractClient(async () => hostile)
            .unpairRcs()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-unpair");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_UNPAIR/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects unpair accessors without evaluating them");

    const mutable = { ...RCS_UNPAIR_SUCCESS_FIXTURE };
    const client = createAdminContractClient(async () => mutable);
    const snapshot = await client.unpairRcs();
    mutable.resumed = false;
    assertDetachedEqual(snapshot, RCS_UNPAIR_SUCCESS_FIXTURE);
});

test("chat query schemas preserve legacy parsing and narrow the scheduling hydration", () => {
    assert.deepEqual(AdminDashboardRoutes.queryChats, {
        name: "get-chats",
        method: "POST",
        path: "/api/v1/chat/query"
    });
    assert.equal(AdminDashboardOperations.queryChats.inputSchema, QueryChatsInputSchema);
    assert.equal(AdminDashboardOperations.queryChats.outputSchema, QueryChatsResultSchema);

    assert.deepEqual(
        QueryChatsInputSchema.parse({
            with: ["participants", "future-hydration"],
            limit: "25",
            offset: "2",
            privateCanary: "PRIVATE_CHAT_INPUT"
        }),
        { with: ["participants", "future-hydration"], limit: 25, offset: 2 }
    );
    assert.deepEqual(QueryChatsInputSchema.parse({}), {});
    assert.deepEqual(QueryChatsInputSchema.parse(QUERY_CHATS_INPUT_FIXTURE), QUERY_CHATS_INPUT_FIXTURE);
    for (const malformed of [
        { with: "participants" },
        { limit: 0 },
        { limit: 1.5 },
        { limit: 1_001 },
        { offset: -1 },
        { offset: 1.5 }
    ]) {
        assert.equal(QueryChatsInputSchema.safeParse(malformed).success, false);
    }

    const fullLastMessage = {
        guid: "message-guid",
        originalROWID: 42,
        text: "Hello",
        subject: null,
        dateCreated: 1_800_000_000_000,
        dateRead: null,
        dateDelivered: null,
        dateEdited: 1_800_000_000_100,
        dateRetracted: null,
        isFromMe: true,
        isDelivered: false,
        isRead: false,
        isSent: true,
        wasDeliveredQuietly: false,
        didNotifyRecipient: false,
        isAudioMessage: false,
        itemType: null,
        groupTitle: null,
        groupActionType: null,
        associatedMessageGuid: null,
        associatedMessageType: null,
        associatedMessageEmoji: null,
        balloonBundleId: "com.apple.messages.URLBalloonProvider",
        expressiveSendStyleId: null,
        threadOriginatorGuid: null,
        threadOriginatorPart: null,
        partCount: 1,
        messagePartTopology: {
            complete: true,
            originalPartIndexes: [0, 2],
            currentParts: [{ index: 0, kind: "text" as const }],
            attachmentOwnership: [{ attachmentGuid: "attachment-guid", partIndex: 2 }]
        },
        messageSummaryInfo: {
            editedParts: { 0: [{ date: 1_800_000_000_100, text: "Hello" }] },
            retractedParts: [2]
        },
        isScheduled: true,
        // Part 2 was retracted: its GUID remains in historical ownership, while the ordinary
        // attachment and rich-link payload fields expose only surviving content.
        attachments: [],
        handle: {
            address: "+15550001111",
            country: "US",
            uncanonicalizedId: null,
            service: "iMessage"
        }
    };
    const fullHydration = {
        chats: [
            {
                ...QUERY_CHATS_RESULT_FIXTURE.chats[0]!,
                lastMessage: fullLastMessage,
                backgroundChannelGuid: "background-guid",
                lastReadMessageTimestamp: 1_800_000_000_200
            }
        ]
    };
    assert.deepEqual(QueryChatsResultSchema.parse(fullHydration), fullHydration);
    const rcsProviderEpoch = `gpe1_${"A".repeat(43)}`;
    const rcsAttachment = {
        guid: `rcs-media-g1.${rcsProviderEpoch}.bWVzc2FnZQ.bWVkaWE`,
        providerEpoch: rcsProviderEpoch,
        uti: null,
        mimeType: "image/png",
        transferName: "image.png",
        totalBytes: 4,
        isSticker: false,
        hideAttachment: false,
        height: null,
        width: null
    };
    const rcsHydration = {
        chats: [
            {
                guid: `RCS;-;g1.${rcsProviderEpoch}.Y29udmVyc2F0aW9u`,
                providerEpoch: rcsProviderEpoch,
                chatIdentifier: "+15550002222",
                displayName: null,
                style: 45,
                isArchived: false,
                groupId: null,
                lastMessage: {
                    ...fullLastMessage,
                    guid: `rcs-g1.${rcsProviderEpoch}.bWVzc2FnZQ`,
                    providerEpoch: rcsProviderEpoch,
                    messagePartTopology: undefined,
                    messageSummaryInfo: undefined,
                    isScheduled: undefined,
                    attachments: [rcsAttachment]
                }
            }
        ]
    };
    assert.deepEqual(QueryChatsResultSchema.parse(rcsHydration), rcsHydration);
    for (const malformedEpoch of [`gpe1_${"A".repeat(42)}`, `gpe1_${"A".repeat(42)}B`]) {
        assert.equal(
            QueryChatsResultSchema.safeParse({
                chats: [{ ...rcsHydration.chats[0]!, providerEpoch: malformedEpoch }]
            }).success,
            false
        );
    }
    const retractedAttachment = {
        guid: "attachment-guid",
        uti: "public.data",
        mimeType: "application/octet-stream",
        transferName: "removed.bin",
        totalBytes: 4,
        isSticker: false,
        hideAttachment: false,
        height: null,
        width: null
    };
    for (const unsafeLastMessage of [
        { ...fullLastMessage, subject: "removed subject" },
        { ...fullLastMessage, attachments: [retractedAttachment] },
        {
            ...fullLastMessage,
            messageSummaryInfo: {
                ...fullLastMessage.messageSummaryInfo,
                editedParts: { 2: [{ date: null, text: "removed revision" }] }
            }
        },
        {
            ...fullLastMessage,
            messageSummaryInfo: {
                ...fullLastMessage.messageSummaryInfo,
                editedParts: {
                    0: Array.from({ length: 65 }, () => ({ date: null, text: "over bound" }))
                }
            }
        }
    ]) {
        assert.equal(
            QueryChatsResultSchema.safeParse({
                chats: [{ ...fullHydration.chats[0]!, lastMessage: unsafeLastMessage }]
            }).success,
            false
        );
    }
    const correlatedLastMessage = {
        ...fullLastMessage,
        tempGuid: "client-generated-id",
        attemptGuid: "11111111-1111-4111-8111-111111111111",
        clientAttemptGeneration: 3
    };
    const correlatedHydration = {
        chats: [{ ...fullHydration.chats[0]!, lastMessage: correlatedLastMessage }]
    };
    assert.deepEqual(QueryChatsResultSchema.parse(correlatedHydration), correlatedHydration);
    for (const lastMessage of [
        { ...correlatedLastMessage, tempGuid: undefined },
        { ...correlatedLastMessage, attemptGuid: undefined },
        { ...correlatedLastMessage, clientAttemptGeneration: undefined },
        { ...correlatedLastMessage, isFromMe: false },
        { ...correlatedLastMessage, tempGuid: "é".repeat(129) },
        { ...correlatedLastMessage, tempGuid: "\ud800" }
    ]) {
        assert.equal(
            QueryChatsResultSchema.safeParse({
                chats: [{ ...correlatedHydration.chats[0]!, lastMessage }]
            }).success,
            false
        );
    }
    assert.deepEqual(SchedulingChatsResultSchema.parse(QUERY_CHATS_RESULT_FIXTURE), QUERY_CHATS_RESULT_FIXTURE);

    const unhydrated = {
        chats: [
            {
                guid: "iMessage;-;+15550002222",
                chatIdentifier: "+15550002222",
                displayName: null,
                style: null,
                isArchived: false,
                groupId: null
            }
        ]
    };
    assert.deepEqual(QueryChatsResultSchema.parse(unhydrated), unhydrated);
    assert.equal(SchedulingChatsResultSchema.safeParse(unhydrated).success, false);
    assert.equal(SchedulingChatsResultSchema.safeParse(fullHydration).success, false);

    const schedulingChat = QUERY_CHATS_RESULT_FIXTURE.chats[0]!;
    const schedulingHandle = schedulingChat.participants[0]!;
    for (const malformed of [
        { ...QUERY_CHATS_RESULT_FIXTURE, privateCanary: "PRIVATE_CHAT_RESULT" },
        { chats: [{ ...schedulingChat, privateCanary: "PRIVATE_CHAT_RESULT" }] },
        {
            chats: [
                {
                    ...schedulingChat,
                    participants: [{ ...schedulingHandle, privateCanary: "PRIVATE_CHAT_RESULT" }]
                }
            ]
        },
        { chats: [{ ...schedulingChat, style: Number.POSITIVE_INFINITY }] },
        { chats: [{ ...schedulingChat, lastReadMessageTimestamp: Number.NaN }] }
    ]) {
        assert.equal(QueryChatsResultSchema.safeParse(malformed).success, false);
        assert.equal(SchedulingChatsResultSchema.safeParse(malformed).success, false);
    }
});

test("scheduled chat query sends fixed fresh hydration and returns detached data", async () => {
    const callSnapshots: unknown[][] = [];
    const requestBodies: Array<{ with: string[] }> = [];
    const mutable = structuredClone(QUERY_CHATS_RESULT_FIXTURE);
    const client = createAdminContractClient(async (...args) => {
        callSnapshots.push(structuredClone(args));
        const body = args[2] as { with: string[] };
        requestBodies.push(body);
        body.with.push("transport-mutation");
        return mutable;
    });

    assert.equal(client.queryChats.length, 0);
    const firstPending = client.queryChats();
    assert.ok(firstPending instanceof Promise);
    const first = await firstPending;
    const second = await client.queryChats();
    mutable.chats[0]!.displayName = "changed-after-return";
    mutable.chats[0]!.participants[0]!.address = "changed-after-return";

    assertDetachedEqual(first, QUERY_CHATS_RESULT_FIXTURE);
    assertDetachedEqual(second, QUERY_CHATS_RESULT_FIXTURE);
    assert.deepEqual(callSnapshots, [
        [AdminDashboardRoutes.queryChats.method, AdminDashboardRoutes.queryChats.path, QUERY_CHATS_INPUT_FIXTURE],
        [AdminDashboardRoutes.queryChats.method, AdminDashboardRoutes.queryChats.path, QUERY_CHATS_INPUT_FIXTURE]
    ]);
    assert.notEqual(requestBodies[0], requestBodies[1]);
    assert.notEqual(requestBodies[0]?.with, requestBodies[1]?.with);

    const synchronousFailure = new Error("chat transport failed synchronously");
    const rejection = createAdminContractClient((() => {
        throw synchronousFailure;
    }) as never).queryChats();
    assert.ok(rejection instanceof Promise);
    await assert.rejects(rejection, reason => reason === synchronousFailure);
});

test("scheduled chat query rejects malformed and hostile graphs without reflecting them", async () => {
    const chat = QUERY_CHATS_RESULT_FIXTURE.chats[0]!;
    const handle = chat.participants[0]!;
    const sparseChats: unknown[] = [];
    sparseChats[1] = chat;
    const sparseParticipants: unknown[] = [];
    sparseParticipants[1] = handle;
    const malformed: unknown[] = [
        {},
        { chats: {} },
        { chats: [{ ...chat, participants: undefined }] },
        { chats: [{ ...chat, lastMessage: null }] },
        { chats: [{ ...chat, privateCanary: "PRIVATE_CHAT_RESULT" }] },
        { chats: [{ ...chat, participants: [{ ...handle, service: 42 }] }] },
        { chats: [{ ...chat, participants: [{ ...handle, privateCanary: "PRIVATE_CHAT_RESULT" }] }] },
        { chats: [{ ...chat, style: Number.POSITIVE_INFINITY }] },
        { chats: [{ ...chat, lastReadMessageTimestamp: Number.NEGATIVE_INFINITY }] },
        { chats: sparseChats },
        { chats: [{ ...chat, participants: sparseParticipants }] },
        { ...QUERY_CHATS_RESULT_FIXTURE, privateCanary: "PRIVATE_CHAT_RESULT" }
    ];

    let getterReads = 0;
    const accessorChat = Object.defineProperty({ ...chat }, "displayName", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_CHAT_GETTER";
        }
    });
    const nonEnumerable = structuredClone(QUERY_CHATS_RESULT_FIXTURE);
    Object.defineProperty(nonEnumerable.chats[0]!, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_CHAT_NONENUMERABLE"
    });
    const customPrototype = Object.assign(
        Object.create({ privateCanary: "PRIVATE_CHAT_PROTOTYPE" }),
        QUERY_CHATS_RESULT_FIXTURE
    );
    const cyclic: { chats: unknown[] } = { chats: [] };
    cyclic.chats.push(cyclic);
    const hostile: unknown[] = [
        { chats: [accessorChat] },
        nonEnumerable,
        customPrototype,
        {
            ...QUERY_CHATS_RESULT_FIXTURE,
            [Symbol("PRIVATE_CHAT_SYMBOL")]: true
        },
        new Proxy(structuredClone(QUERY_CHATS_RESULT_FIXTURE), {
            ownKeys() {
                throw new Error("PRIVATE_CHAT_PROXY");
            }
        }),
        cyclic
    ];

    for (const value of [...malformed, ...hostile]) {
        const error = await createAdminContractClient(async () => value)
            .queryChats()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "get-chats");
        assert.equal(error.message, "The server returned an invalid response for get-chats");
        assert.doesNotMatch(error.message, /PRIVATE_CHAT/);
    }
    assert.equal(getterReads, 0, "chat accessors are rejected without being evaluated");
});

test("scheduled mutation schemas preserve legacy coercion, stripping, and fidelity rules", () => {
    assert.deepEqual(AdminDashboardRoutes.createScheduledMessage, {
        name: "create-scheduled-message",
        method: "POST",
        path: "/api/v1/scheduled-message"
    });
    assert.deepEqual(AdminDashboardRoutes.updateScheduledMessage, {
        name: "update-scheduled-message",
        method: "PUT",
        path: "/api/v1/scheduled-message/:id"
    });
    assert.equal(AdminDashboardOperations.createScheduledMessage.inputSchema, CreateScheduledMessageInputSchema);
    assert.equal(AdminDashboardOperations.createScheduledMessage.outputSchema, ScheduledMessageResultSchema);
    assert.equal(AdminDashboardOperations.updateScheduledMessage.inputSchema, UpdateScheduledMessageInputSchema);
    assert.equal(AdminDashboardOperations.updateScheduledMessage.outputSchema, ScheduledMessageResultSchema);

    assert.deepEqual(
        CreateScheduledMessageInputSchema.parse(CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
    );
    assert.deepEqual(
        UpdateScheduledMessageInputSchema.parse(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE),
        UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
    );
    assert.deepEqual(
        ScheduledMessageResultSchema.parse(UPDATED_SCHEDULED_MESSAGE_FIXTURE),
        UPDATED_SCHEDULED_MESSAGE_FIXTURE
    );

    const retiredNestedReplyFidelity = {
        payload: {
            chatGuid: "iMessage;-;+15550001111",
            message: "Nested legacy message",
            partIndex: "2",
            strippedNested: "PRIVATE_NESTED_CANARY"
        },
        scheduledFor: String(SCHEDULED_MESSAGE_FIXTURE.scheduledFor),
        schedule: {
            type: "once",
            interval: "9",
            intervalType: "daily",
            strippedSchedule: "PRIVATE_SCHEDULE_CANARY"
        },
        strippedTopLevel: "PRIVATE_TOP_LEVEL_CANARY"
    };
    assert.equal(
        CreateScheduledMessageInputSchema.safeParse(retiredNestedReplyFidelity).success,
        false,
        "retired Private API reply fidelity is not accepted by AppleScript-only scheduling"
    );
    const nestedLegacy = {
        ...retiredNestedReplyFidelity,
        payload: {
            chatGuid: retiredNestedReplyFidelity.payload.chatGuid,
            message: retiredNestedReplyFidelity.payload.message,
            strippedNested: retiredNestedReplyFidelity.payload.strippedNested
        }
    };
    assert.deepEqual(CreateScheduledMessageInputSchema.parse(nestedLegacy), {
        payload: {
            chatGuid: "iMessage;-;+15550001111",
            message: "Nested legacy message"
        },
        scheduledFor: SCHEDULED_MESSAGE_FIXTURE.scheduledFor,
        schedule: { type: "once" }
    });
    assert.deepEqual(
        ScheduledMessageScheduleInputSchema.parse({
            type: "recurring",
            interval: "3",
            intervalType: "weekly",
            stripped: true
        }),
        { type: "recurring", interval: 3, intervalType: "weekly" }
    );
    assert.equal(
        ScheduledMessageScheduleInputSchema.safeParse({
            type: "recurring",
            interval: 0,
            intervalType: "weekly"
        }).success,
        false
    );

    const retiredUpdateReplyFidelity = {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        payload: {
            partIndex: "0",
            attachmentName: null,
            attachmentData: null,
            strippedNested: true
        },
        scheduledFor: String(SCHEDULED_MESSAGE_FIXTURE.scheduledFor),
        strippedTopLevel: true
    };
    assert.equal(
        UpdateScheduledMessageInputSchema.safeParse(retiredUpdateReplyFidelity).success,
        false,
        "updates cannot add retired Private API reply fidelity"
    );
    const updateWithLegacyEnvelope = {
        ...retiredUpdateReplyFidelity,
        payload: {
            attachmentName: retiredUpdateReplyFidelity.payload.attachmentName,
            attachmentData: retiredUpdateReplyFidelity.payload.attachmentData,
            strippedNested: retiredUpdateReplyFidelity.payload.strippedNested
        }
    };
    assert.deepEqual(UpdateScheduledMessageInputSchema.parse(updateWithLegacyEnvelope), {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        payload: { attachmentName: null, attachmentData: null },
        scheduledFor: SCHEDULED_MESSAGE_FIXTURE.scheduledFor
    });
    assert.deepEqual(
        UpdateScheduledMessageInputSchema.parse({ id: SCHEDULED_MESSAGE_FIXTURE.id }),
        { id: SCHEDULED_MESSAGE_FIXTURE.id },
        "no-op updates remain valid"
    );

    const canonicalBase64 = ["AA==", "AAA=", "AAAA", "AQIDBA==", "//8=", "YWJjZA=="];
    const nonCanonicalBase64: unknown[] = [
        "",
        "A",
        "AAA",
        "A===",
        "====",
        "AB==",
        "AAB=",
        "YWJjZA",
        "YWJjZA====",
        "YWJjZA==\n",
        "AA-_",
        42,
        null
    ];
    assert.deepEqual(
        canonicalBase64.map(isCanonicalBase64),
        canonicalBase64.map(() => true)
    );
    assert.deepEqual(
        nonCanonicalBase64.map(isCanonicalBase64),
        nonCanonicalBase64.map(() => false)
    );
    assert.equal(
        CreateScheduledMessageInputSchema.safeParse({
            ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            attachmentName: "example.bin",
            attachmentData: "AA=="
        }).success,
        false,
        "new scheduled messages no longer accept attachment fidelity even when its base64 is canonical"
    );

    for (const malformed of [
        { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, attachmentName: "only-name.bin" },
        { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, attachmentData: "AA==" },
        {
            ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            method: "apple-script",
            subject: "Cannot preserve this subject"
        },
        {
            ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            payload: { method: "apple-script", effectId: "gentle" }
        },
        {
            ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            attachmentName: null,
            attachmentData: "AA=="
        },
        {
            ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            method: "apple-script",
            partIndex: 0
        }
    ]) {
        const schema = "id" in malformed ? UpdateScheduledMessageInputSchema : CreateScheduledMessageInputSchema;
        assert.equal(schema.safeParse(malformed).success, false);
    }
    assert.equal(
        CreateScheduledMessageInputSchema.safeParse({
            ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            method: "apple-script",
            subject: ""
        }).success,
        false,
        "even an empty subject is retired fidelity because the field remains explicitly present"
    );
});

test("scheduled list is producer-accurate, no-body, exact, detached, and non-reflective", async () => {
    assert.deepEqual(AdminDashboardRoutes.listScheduledMessages, {
        name: "list-scheduled-messages",
        method: "GET",
        path: "/api/v1/scheduled-message"
    });
    assert.equal(AdminDashboardOperations.listScheduledMessages.inputSchema, ListScheduledMessagesInputSchema);
    assert.equal(AdminDashboardOperations.listScheduledMessages.outputSchema, ListScheduledMessagesResultSchema);
    assert.deepEqual(ListScheduledMessagesInputSchema.parse({ credential: "legacy", queryCanary: true }), {
        credential: "legacy",
        queryCanary: true
    });
    assert.deepEqual(ScheduledMessageResultSchema.parse(SCHEDULED_MESSAGE_FIXTURE), SCHEDULED_MESSAGE_FIXTURE);
    assert.deepEqual(
        ListScheduledMessagesResultSchema.parse(LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE),
        LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE
    );

    const deliberatelyWeakLegacyResult = {
        ...SCHEDULED_MESSAGE_FIXTURE,
        schedule: { type: "once" as const, interval: 2, intervalType: "daily" as const },
        subject: null,
        method: null,
        effectId: null,
        selectedMessageGuid: null,
        partIndex: null,
        sentAt: null,
        attachmentName: null,
        error: "legacy stored failure detail"
    };
    assert.equal(
        ScheduledMessageResultSchema.safeParse(deliberatelyWeakLegacyResult).success,
        true,
        "the result keeps the producer's deliberately weak legacy relations"
    );

    const calls: unknown[][] = [];
    const mutable = structuredClone(LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        return mutable;
    });
    const snapshot = await client.listScheduledMessages();
    mutable.scheduledMessages[0]!.text = "changed-after-return";
    mutable.scheduledMessages.push({ ...SCHEDULED_MESSAGE_FIXTURE, id: "00000000-0000-0000-0000-000000000000" });
    assertDetachedEqual(snapshot, LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assert.deepEqual(
        calls,
        [[AdminDashboardRoutes.listScheduledMessages.method, AdminDashboardRoutes.listScheduledMessages.path]],
        "list uses exactly two transport arguments and no request body"
    );

    for (const malformed of [
        {},
        { scheduledMessages: {} },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, id: "not-a-uuid" }] },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, scheduledFor: -1 }] },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, scheduledFor: 1.5 }] },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, status: "cancelled" }] },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, privateCanary: "PRIVATE_SCHEDULED_LIST" }] },
        { scheduledMessages: [{ ...SCHEDULED_MESSAGE_FIXTURE, schedule: { type: "once", privateCanary: true } }] },
        { ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE, privateCanary: "PRIVATE_SCHEDULED_LIST" }
    ]) {
        const error = await createAdminContractClient(async () => malformed)
            .listScheduledMessages()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "list-scheduled-messages");
        assert.equal(error.message, "The server returned an invalid response for list-scheduled-messages");
        assert.equal(error.message.includes("PRIVATE_SCHEDULED_LIST"), false);
    }

    let getterReads = 0;
    const accessorOutput = Object.defineProperty({}, "scheduledMessages", {
        enumerable: true,
        get() {
            getterReads += 1;
            return [SCHEDULED_MESSAGE_FIXTURE];
        }
    });
    const customPrototypeOutput = Object.assign(
        Object.create({ privateCanary: "PRIVATE_SCHEDULED_LIST_PROTOTYPE" }),
        LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE
    );
    const symbolOutput = {
        ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
        [Symbol("PRIVATE_SCHEDULED_LIST_SYMBOL")]: true
    };
    const nonEnumerableOutput = { ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE };
    Object.defineProperty(nonEnumerableOutput, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_SCHEDULED_LIST_NONENUMERABLE"
    });
    const sparseMessages: unknown[] = [];
    sparseMessages[1] = SCHEDULED_MESSAGE_FIXTURE;
    for (const hostile of [
        accessorOutput,
        customPrototypeOutput,
        symbolOutput,
        nonEnumerableOutput,
        { scheduledMessages: sparseMessages },
        new Proxy(
            { ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_SCHEDULED_LIST_PROXY");
                }
            }
        )
    ]) {
        const error = await createAdminContractClient(async () => hostile)
            .listScheduledMessages()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "list-scheduled-messages");
        assert.equal(error.message, "The server returned an invalid response for list-scheduled-messages");
        assert.equal(error.message.includes("PRIVATE_SCHEDULED_LIST"), false);
    }
    assert.equal(getterReads, 0, "list accessors are rejected without being evaluated");
});

test("scheduled mutation client uses exact detached transports and rejects hostile graphs privately", async () => {
    const updatePath = AdminDashboardRoutes.updateScheduledMessage.path.replace(
        ":id",
        encodeURIComponent(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.id)
    );
    const calls: unknown[][] = [];
    const mutableCreated = structuredClone(SCHEDULED_MESSAGE_FIXTURE);
    const mutableUpdated = structuredClone(UPDATED_SCHEDULED_MESSAGE_FIXTURE);
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        const [method, path] = args;
        if (method === AdminDashboardRoutes.createScheduledMessage.method) return mutableCreated;
        if (method === AdminDashboardRoutes.updateScheduledMessage.method && path === updatePath) {
            return mutableUpdated;
        }
        throw new Error("unexpected scheduled-message transport call");
    });

    const createInput = structuredClone(CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE);
    const createPending = client.createScheduledMessage(createInput);
    createInput.text = "changed-after-call";
    const created = await createPending;

    const updateInput = structuredClone(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE);
    const updatePending = client.updateScheduledMessage(updateInput);
    updateInput.text = "changed-after-call";
    const updated = await updatePending;

    mutableCreated.text = "changed-after-return";
    mutableUpdated.text = "changed-after-return";
    assertDetachedEqual(created, SCHEDULED_MESSAGE_FIXTURE);
    assertDetachedEqual(updated, UPDATED_SCHEDULED_MESSAGE_FIXTURE);
    assertPlainDataEqual(
        calls,
        [
            [
                AdminDashboardRoutes.createScheduledMessage.method,
                AdminDashboardRoutes.createScheduledMessage.path,
                CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
            ],
            [
                AdminDashboardRoutes.updateScheduledMessage.method,
                updatePath,
                { text: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.text }
            ]
        ],
        "create sends a detached body and update keeps its id in the URL only"
    );

    const mismatched = {
        ...UPDATED_SCHEDULED_MESSAGE_FIXTURE,
        id: "00000000-0000-0000-0000-000000000000"
    };
    const mismatch = await createAdminContractClient(async () => mismatched)
        .updateScheduledMessage(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE)
        .catch(reason => reason as Error);
    assert.ok(mismatch instanceof AdminContractViolationError);
    assert.equal(mismatch.operation, "update-scheduled-message");

    const invalidInputs: ReadonlyArray<
        readonly [
            string,
            (candidate: ReturnType<typeof createAdminContractClient>, input: never) => Promise<unknown>,
            unknown
        ]
    > = [
        [
            "create-scheduled-message",
            (candidate, input) => candidate.createScheduledMessage(input),
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, privateCanary: "PRIVATE_CREATE_INPUT" }
        ],
        [
            "create-scheduled-message",
            (candidate, input) => candidate.createScheduledMessage(input),
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, payload: { chatGuid: "legacy" } }
        ],
        [
            "create-scheduled-message",
            (candidate, input) => candidate.createScheduledMessage(input),
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, scheduledFor: "1800000000000" }
        ],
        [
            "create-scheduled-message",
            (candidate, input) => candidate.createScheduledMessage(input),
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, schedule: { type: "once", interval: 2 } }
        ],
        [
            "create-scheduled-message",
            (candidate, input) => candidate.createScheduledMessage(input),
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, attachmentName: "only-name.bin" }
        ],
        [
            "update-scheduled-message",
            (candidate, input) => candidate.updateScheduledMessage(input),
            { ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, id: "." }
        ],
        [
            "update-scheduled-message",
            (candidate, input) => candidate.updateScheduledMessage(input),
            { ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, message: "legacy browser field" }
        ],
        [
            "update-scheduled-message",
            (candidate, input) => candidate.updateScheduledMessage(input),
            { ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, attachmentName: null }
        ],
        [
            "update-scheduled-message",
            (candidate, input) => candidate.updateScheduledMessage(input),
            { ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE, method: "apple-script", partIndex: 0 }
        ]
    ];
    for (const [operation, invoke, input] of invalidInputs) {
        let transportCalls = 0;
        const error = await invoke(
            createAdminContractClient(async () => {
                transportCalls += 1;
                return SCHEDULED_MESSAGE_FIXTURE;
            }),
            input as never
        ).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, `${operation} input`);
        assert.equal(error.message, `The server returned an invalid response for ${operation} input`);
        assert.doesNotMatch(error.message, /PRIVATE_CREATE_INPUT|legacy browser field/);
        assert.equal(transportCalls, 0, `${operation} rejects invalid input before transport`);
    }

    let inputGetterReads = 0;
    const accessorCreateInput = { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE };
    Object.defineProperty(accessorCreateInput, "chatGuid", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return "PRIVATE_SCHEDULED_INPUT_ACCESSOR";
        }
    });
    const nonEnumerableCreateInput = { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE };
    Object.defineProperty(nonEnumerableCreateInput, "privateCanary", { value: true, enumerable: false });
    const symbolCreateInput = {
        ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
        [Symbol("PRIVATE_SCHEDULED_INPUT_SYMBOL")]: true
    };
    const customPrototypeCreateInput = Object.assign(
        Object.create({ privateCanary: true }),
        CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
    );
    for (const hostileInput of [
        accessorCreateInput,
        new Proxy(
            { ...CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_SCHEDULED_INPUT_PROXY");
                }
            }
        ),
        nonEnumerableCreateInput,
        symbolCreateInput,
        customPrototypeCreateInput
    ]) {
        let transportCalls = 0;
        const error = await createAdminContractClient(async () => {
            transportCalls += 1;
            return SCHEDULED_MESSAGE_FIXTURE;
        })
            .createScheduledMessage(hostileInput as never)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "create-scheduled-message input");
        assert.equal(transportCalls, 0);
    }
    assert.equal(inputGetterReads, 0, "input accessors are rejected without being evaluated");

    const accessorUpdateInput = { ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE };
    Object.defineProperty(accessorUpdateInput, "text", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return "PRIVATE_SCHEDULED_UPDATE_ACCESSOR";
        }
    });
    let updateTransportCalls = 0;
    const accessorUpdateError = await createAdminContractClient(async () => {
        updateTransportCalls += 1;
        return UPDATED_SCHEDULED_MESSAGE_FIXTURE;
    })
        .updateScheduledMessage(accessorUpdateInput as never)
        .catch(reason => reason as Error);
    assert.ok(accessorUpdateError instanceof AdminContractViolationError);
    assert.equal(accessorUpdateError.operation, "update-scheduled-message input");
    assert.equal(inputGetterReads, 0);
    assert.equal(updateTransportCalls, 0);

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({}, "id", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return SCHEDULED_MESSAGE_FIXTURE.id;
        }
    });
    const nonEnumerableOutput = { ...SCHEDULED_MESSAGE_FIXTURE };
    Object.defineProperty(nonEnumerableOutput, "privateCanary", { value: true, enumerable: false });
    const symbolOutput = {
        ...SCHEDULED_MESSAGE_FIXTURE,
        [Symbol("PRIVATE_SCHEDULED_OUTPUT_SYMBOL")]: true
    };
    const customPrototypeOutput = Object.assign(Object.create({ privateCanary: true }), SCHEDULED_MESSAGE_FIXTURE);
    for (const output of [
        accessorOutput,
        new Proxy(
            { ...SCHEDULED_MESSAGE_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_SCHEDULED_OUTPUT_PROXY");
                }
            }
        ),
        nonEnumerableOutput,
        symbolOutput,
        customPrototypeOutput
    ]) {
        for (const [operation, invoke] of [
            [
                "create-scheduled-message",
                (candidate: ReturnType<typeof createAdminContractClient>) =>
                    candidate.createScheduledMessage(CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE)
            ],
            [
                "update-scheduled-message",
                (candidate: ReturnType<typeof createAdminContractClient>) =>
                    candidate.updateScheduledMessage(UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE)
            ]
        ] as const) {
            const error = await invoke(createAdminContractClient(async () => output)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.equal(error.message, `The server returned an invalid response for ${operation}`);
        }
    }
    assert.equal(outputGetterReads, 0, "output accessors are rejected without being evaluated");
});

test("scheduled deletion keeps legacy server inputs while the browser boundary is exact and detached", async () => {
    assert.deepEqual(AdminDashboardRoutes.deleteScheduledMessage, {
        name: "delete-scheduled-message",
        method: "DELETE",
        path: "/api/v1/scheduled-message/:id"
    });
    assert.deepEqual(AdminDashboardRoutes.deleteAllScheduledMessages, {
        name: "delete-scheduled-messages",
        method: "DELETE",
        path: "/api/v1/scheduled-message"
    });
    assert.equal(AdminDashboardOperations.deleteScheduledMessage.inputSchema, DeleteScheduledMessageInputSchema);
    assert.equal(AdminDashboardOperations.deleteScheduledMessage.outputSchema, DeleteScheduledMessageResultSchema);
    assert.equal(
        AdminDashboardOperations.deleteAllScheduledMessages.inputSchema,
        DeleteAllScheduledMessagesInputSchema
    );
    assert.equal(
        AdminDashboardOperations.deleteAllScheduledMessages.outputSchema,
        DeleteAllScheduledMessagesResultSchema
    );

    const id = "legacy/ café 😀 %2F scheduled?#";
    assert.deepEqual(
        DeleteScheduledMessageInputSchema.parse({ id, legacyCredential: "pw" }),
        { id },
        "the server keeps its legacy strip behavior"
    );
    assert.equal(DeleteScheduledMessageInputSchema.safeParse({ id: "" }).success, false);
    for (const legacyDotSegment of [".", ".."] as const) {
        assert.deepEqual(
            DeleteScheduledMessageInputSchema.parse({ id: legacyDotSegment }),
            { id: legacyDotSegment },
            "the shared server schema keeps legacy lookup compatibility"
        );
    }
    assert.deepEqual(
        DeleteAllScheduledMessagesInputSchema.parse({ legacyCredential: "pw", queryCanary: true }),
        { legacyCredential: "pw", queryCanary: true },
        "the collection request keeps passthrough compatibility"
    );
    assert.deepEqual(
        DeleteScheduledMessageResultSchema.parse(DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE),
        DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE
    );
    assert.deepEqual(
        DeleteAllScheduledMessagesResultSchema.parse(DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE),
        DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE
    );
    assert.equal(
        DeleteAllScheduledMessagesResultSchema.safeParse({ removed: Number.MAX_SAFE_INTEGER + 1 }).success,
        true,
        "the shared server schema preserves the existing nonnegative-integer domain"
    );

    const calls: unknown[][] = [];
    const mutableSingle: { removed: boolean } = { removed: true };
    const mutableAll = { removed: 2 };
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        return args[1] === AdminDashboardRoutes.deleteAllScheduledMessages.path ? mutableAll : mutableSingle;
    });
    const input = { ...DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE, id };
    const singlePending = client.deleteScheduledMessage(input);
    input.id = "changed-after-call";
    const single = await singlePending;
    mutableSingle.removed = false;
    const all = await client.deleteAllScheduledMessages();
    mutableAll.removed = 9;
    assertDetachedEqual(single, DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE);
    assertDetachedEqual(all, DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE);
    assert.deepEqual(
        calls,
        [
            [
                AdminDashboardRoutes.deleteScheduledMessage.method,
                AdminDashboardRoutes.deleteScheduledMessage.path.replace(":id", encodeURIComponent(id))
            ],
            [
                AdminDashboardRoutes.deleteAllScheduledMessages.method,
                AdminDashboardRoutes.deleteAllScheduledMessages.path
            ]
        ],
        "both DELETE transports use exactly two arguments and encode the item id once"
    );

    const customPrototypeInput = Object.assign(
        Object.create({ inheritedCanary: "PRIVATE_SCHEDULED_DELETE_PROTOTYPE_CANARY" }),
        { id: "valid" }
    );
    const symbolInput = {
        id: "valid",
        [Symbol("PRIVATE_SCHEDULED_DELETE_SYMBOL_CANARY")]: true
    };
    const nonEnumerableInput = { id: "valid" };
    Object.defineProperty(nonEnumerableInput, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_SCHEDULED_DELETE_NONENUMERABLE_CANARY"
    });
    const sparseInput: unknown[] = [];
    sparseInput[1] = { id: "valid" };
    for (const invalidInput of [
        {},
        { id: "" },
        { id: "." },
        { id: ".." },
        { id: "\uD800" },
        { id: 42 },
        { id: "valid", privateCanary: "PRIVATE_SCHEDULED_DELETE_INPUT_CANARY" },
        customPrototypeInput,
        symbolInput,
        nonEnumerableInput,
        sparseInput,
        new Proxy(
            { id: "valid" },
            {
                ownKeys() {
                    throw new Error("PRIVATE_SCHEDULED_DELETE_PROXY_CANARY");
                }
            }
        )
    ]) {
        let transportCalls = 0;
        const error = await createAdminContractClient(async () => {
            transportCalls += 1;
            return DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE;
        })
            .deleteScheduledMessage(invalidInput as never)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "delete-scheduled-message input");
        assert.equal(error.message, "The server returned an invalid response for delete-scheduled-message input");
        assert.equal(error.message.includes("PRIVATE_SCHEDULED_DELETE"), false);
        assert.equal(transportCalls, 0);
    }

    let getterReads = 0;
    const accessorInput = Object.defineProperty({}, "id", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_SCHEDULED_DELETE_ACCESSOR_CANARY";
        }
    });
    let transportCalls = 0;
    const accessorError = await createAdminContractClient(async () => {
        transportCalls += 1;
        return DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE;
    })
        .deleteScheduledMessage(accessorInput as never)
        .catch(reason => reason as Error);
    assert.ok(accessorError instanceof AdminContractViolationError);
    assert.equal(accessorError.operation, "delete-scheduled-message input");
    assert.equal(accessorError.message, "The server returned an invalid response for delete-scheduled-message input");
    assert.equal(getterReads, 0);
    assert.equal(transportCalls, 0);

    for (const [invoke, operation, removed] of [
        [
            (candidate: ReturnType<typeof createAdminContractClient>) =>
                candidate.deleteScheduledMessage({ id: "valid" }),
            "delete-scheduled-message",
            true
        ],
        [
            (candidate: ReturnType<typeof createAdminContractClient>) => candidate.deleteAllScheduledMessages(),
            "delete-scheduled-messages",
            2
        ]
    ] as const) {
        const error = await invoke(
            createAdminContractClient(async () => ({
                removed,
                privateCanary: "PRIVATE_SCHEDULED_DELETE_OUTPUT_CANARY"
            }))
        ).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, operation);
        assert.equal(error.message, `The server returned an invalid response for ${operation}`);
        assert.equal(error.message.includes("PRIVATE_SCHEDULED_DELETE"), false);

        let outputGetterReads = 0;
        const accessorOutput = Object.defineProperty({}, "removed", {
            enumerable: true,
            get() {
                outputGetterReads += 1;
                return removed;
            }
        });
        const customPrototypeOutput = Object.assign(
            Object.create({ privateCanary: "PRIVATE_SCHEDULED_DELETE_OUTPUT_PROTOTYPE_CANARY" }),
            { removed }
        );
        const symbolOutput = {
            removed,
            [Symbol("PRIVATE_SCHEDULED_DELETE_OUTPUT_SYMBOL_CANARY")]: true
        };
        const nonEnumerableOutput = { removed };
        Object.defineProperty(nonEnumerableOutput, "privateCanary", {
            enumerable: false,
            value: "PRIVATE_SCHEDULED_DELETE_OUTPUT_NONENUMERABLE_CANARY"
        });
        const sparseOutput: unknown[] = [];
        sparseOutput[1] = { removed };
        for (const hostileOutput of [
            accessorOutput,
            customPrototypeOutput,
            symbolOutput,
            nonEnumerableOutput,
            sparseOutput,
            new Proxy(
                { removed },
                {
                    ownKeys() {
                        throw new Error("PRIVATE_SCHEDULED_DELETE_OUTPUT_PROXY_CANARY");
                    }
                }
            )
        ]) {
            const hostileError = await invoke(createAdminContractClient(async () => hostileOutput)).catch(
                reason => reason as Error
            );
            assert.ok(hostileError instanceof AdminContractViolationError);
            assert.equal(hostileError.operation, operation);
            assert.equal(hostileError.message, `The server returned an invalid response for ${operation}`);
            assert.equal(hostileError.message.includes("PRIVATE_SCHEDULED_DELETE"), false);
        }
        assert.equal(outputGetterReads, 0, "output accessors are rejected without being evaluated");
    }
});

test("webhook deletion uses path-safe ids and exact detached two-argument transport", async () => {
    const acceptedIds = ["x", "AZaz09._~-", "legacy.webhook_~-42", "x".repeat(256)];
    for (const id of acceptedIds) {
        assert.equal(isWebhookDeletionId(id), true);
        assert.deepEqual(DeleteWebhookInputSchema.parse({ id }), { id });
        const calls: unknown[][] = [];
        const mutableResult: { removed: boolean } = { removed: true };
        const client = createAdminContractClient(async (...args) => {
            calls.push(args);
            return mutableResult;
        });
        const input = { id };
        const pending = client.deleteWebhook(input);
        input.id = "changed-after-call";
        const result = await pending;
        mutableResult.removed = false;
        assertDetachedEqual(result, DELETE_WEBHOOK_SUCCESS_FIXTURE);
        assert.deepEqual(calls, [
            [
                AdminDashboardOperations.deleteWebhook.method,
                AdminDashboardOperations.deleteWebhook.path.replace(":id", encodeURIComponent(id))
            ]
        ]);
    }

    const invalidInputs = [
        {},
        { id: "" },
        { id: "x".repeat(257) },
        { id: "." },
        { id: ".." },
        { id: "legacy/webhook" },
        { id: "legacy+query?#%" },
        { id: "legacy webhook" },
        { id: "café" },
        { id: "\uD800" },
        { id: 42 },
        { id: "valid", privateCanary: "PRIVATE_WEBHOOK_DELETE_INPUT_CANARY" }
    ];
    for (const input of invalidInputs) {
        if (Object.keys(input).length === 1 && "id" in input) {
            assert.equal(isWebhookDeletionId(input.id), false);
        }
        assert.equal(DeleteWebhookInputSchema.safeParse(input).success, false);
        let transportCalls = 0;
        const error = await createAdminContractClient(async () => {
            transportCalls += 1;
            return DELETE_WEBHOOK_SUCCESS_FIXTURE;
        })
            .deleteWebhook(input as never)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "delete-webhook input");
        assert.doesNotMatch(error.message, /PRIVATE_WEBHOOK_DELETE/);
        assert.equal(transportCalls, 0, "invalid ids are rejected before transport");
    }

    for (const result of [
        {},
        { removed: false },
        { removed: "true" },
        { removed: true, privateCanary: "PRIVATE_WEBHOOK_DELETE_OUTPUT_CANARY" }
    ]) {
        assert.equal(DeleteWebhookResultSchema.safeParse(result).success, false);
        const error = await createAdminContractClient(async () => result)
            .deleteWebhook({ id: "valid" })
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "delete-webhook");
        assert.doesNotMatch(error.message, /PRIVATE_WEBHOOK_DELETE/);
    }

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({}, "removed", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return true;
        }
    });
    const nonEnumerableOutput = { ...DELETE_WEBHOOK_SUCCESS_FIXTURE };
    Object.defineProperty(nonEnumerableOutput, "privateCanary", {
        enumerable: false,
        value: "PRIVATE_WEBHOOK_DELETE_NONENUMERABLE_CANARY"
    });
    const symbolOutput = {
        ...DELETE_WEBHOOK_SUCCESS_FIXTURE,
        [Symbol("PRIVATE_WEBHOOK_DELETE_SYMBOL_CANARY")]: true
    };
    const customPrototypeOutput = Object.assign(
        Object.create({ privateCanary: "PRIVATE_WEBHOOK_DELETE_PROTOTYPE_CANARY" }),
        DELETE_WEBHOOK_SUCCESS_FIXTURE
    );
    for (const result of [
        accessorOutput,
        new Proxy(
            { ...DELETE_WEBHOOK_SUCCESS_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_WEBHOOK_DELETE_PROXY_CANARY");
                }
            }
        ),
        customPrototypeOutput,
        symbolOutput,
        nonEnumerableOutput
    ]) {
        const error = await createAdminContractClient(async () => result)
            .deleteWebhook({ id: "valid" })
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "delete-webhook");
        assert.equal(error.message, "The server returned an invalid response for delete-webhook");
        assert.doesNotMatch(error.message, /PRIVATE_WEBHOOK_DELETE/);
    }
    assert.equal(outputGetterReads, 0, "the browser boundary rejects output accessors without evaluating them");

    let getterReads = 0;
    const accessorInput = Object.defineProperty({}, "id", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_WEBHOOK_DELETE_ACCESSOR_CANARY";
        }
    });
    let transportCalls = 0;
    const error = await createAdminContractClient(async () => {
        transportCalls += 1;
        return DELETE_WEBHOOK_SUCCESS_FIXTURE;
    })
        .deleteWebhook(accessorInput as never)
        .catch(reason => reason as Error);
    assert.ok(error instanceof AdminContractViolationError);
    assert.equal(error.operation, "delete-webhook input");
    assert.equal(getterReads, 0, "the browser boundary rejects accessors without evaluating them");
    assert.equal(transportCalls, 0);
});

test("shared webhook CRUD schemas keep registration strict while legacy output stays repairable", () => {
    assert.deepEqual(AdminDashboardRoutes.listWebhooks, {
        name: "list-webhooks",
        method: "GET",
        path: "/api/v1/webhook"
    });
    assert.deepEqual(AdminDashboardRoutes.createWebhook, {
        name: "create-webhook",
        method: "POST",
        path: "/api/v1/webhook"
    });
    assert.deepEqual(AdminDashboardRoutes.updateWebhook, {
        name: "update-webhook",
        method: "PUT",
        path: "/api/v1/webhook/:id"
    });

    assert.deepEqual(CreateWebhookInputSchema.parse(CREATE_WEBHOOK_INPUT_FIXTURE), CREATE_WEBHOOK_INPUT_FIXTURE);
    assert.deepEqual(UpdateWebhookInputSchema.parse(UPDATE_WEBHOOK_INPUT_FIXTURE), UPDATE_WEBHOOK_INPUT_FIXTURE);
    assert.deepEqual(WebhookResultSchema.parse(WEBHOOK_FIXTURE), WEBHOOK_FIXTURE);
    assert.deepEqual(WebhookResultSchema.parse(UPDATED_WEBHOOK_FIXTURE), UPDATED_WEBHOOK_FIXTURE);
    assert.deepEqual(ListWebhooksInputSchema.parse({}), {});
    assert.deepEqual(ListWebhooksResultSchema.parse(LIST_WEBHOOKS_SUCCESS_FIXTURE), LIST_WEBHOOKS_SUCCESS_FIXTURE);

    const urlAt = (length: number): string => {
        const prefix = "https://hooks.example.com/";
        return prefix + "u".repeat(length - prefix.length);
    };
    assert.equal(CreateWebhookInputSchema.safeParse({ url: urlAt(2_048), events: [] }).success, true);
    assert.equal(CreateWebhookInputSchema.safeParse({ url: urlAt(2_049) }).success, false);
    assert.equal(CreateWebhookInputSchema.safeParse({ url: "https://127.0.0.1/private" }).success, false);
    assert.equal(CreateWebhookInputSchema.safeParse({ url: "http://hooks.example.com/insecure" }).success, false);
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", secret: "s".repeat(4_096) }).success,
        true
    );
    assert.equal(CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", secret: "" }).success, false);
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", secret: "s".repeat(4_097) }).success,
        false
    );
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", events: ["e".repeat(128)] }).success,
        true
    );
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", events: ["e".repeat(129)] }).success,
        false
    );
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", events: Array(65).fill("event") })
            .success,
        false
    );
    assert.equal(
        CreateWebhookInputSchema.safeParse({ url: "https://hooks.example.com", id: "client-id" }).success,
        false
    );

    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "safe-id", secret: null }).success, true);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "safe-id", events: [] }).success, true);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "safe-id" }).success, false);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "unsafe/id", events: [] }).success, false);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "safe-id", secret: "" }).success, false);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "safe-id", url: "https://10.0.0.1/private" }).success, false);

    const legacy = {
        ...WEBHOOK_FIXTURE,
        url: "http://127.0.0.1/legacy-private-target"
    };
    assert.equal(WebhookResultSchema.safeParse(legacy).success, true);
    assert.equal(WebhookResultSchema.safeParse({ ...legacy, url: "relative/path" }).success, false);
    assert.equal(WebhookResultSchema.safeParse({ ...legacy, id: "unsafe/id" }).success, false);
    assert.equal(WebhookResultSchema.safeParse({ ...legacy, createdAt: Number.MAX_SAFE_INTEGER + 1 }).success, false);
    assert.equal(WebhookResultSchema.safeParse({ ...legacy, secret: "PRIVATE_WEBHOOK_SECRET" }).success, false);
});

test("browser webhook CRUD uses exact detached transports and rejects hostile graphs privately", async () => {
    const calls: unknown[][] = [];
    const mutableList = structuredClone(LIST_WEBHOOKS_SUCCESS_FIXTURE);
    const mutableCreated = structuredClone(WEBHOOK_FIXTURE);
    const mutableUpdated = structuredClone(UPDATED_WEBHOOK_FIXTURE);
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        const [method, path] = args;
        if (method === "GET") return mutableList;
        if (method === "POST") return mutableCreated;
        if (method === "PUT" && path === `/api/v1/webhook/${encodeURIComponent(WEBHOOK_FIXTURE.id)}`) {
            return mutableUpdated;
        }
        throw new Error("unexpected webhook transport call");
    });

    const createInput = structuredClone(CREATE_WEBHOOK_INPUT_FIXTURE);
    const createPending = client.createWebhook(createInput);
    createInput.events?.push("changed-after-call");
    const created = await createPending;
    const updateInput = structuredClone(UPDATE_WEBHOOK_INPUT_FIXTURE);
    const updatePending = client.updateWebhook(updateInput);
    updateInput.events?.push("changed-after-call");
    const updated = await updatePending;
    const listed = await client.listWebhooks();

    mutableCreated.events.push("changed-after-return");
    mutableUpdated.events.push("changed-after-return");
    mutableList.webhooks[0]!.events.push("changed-after-return");
    assertDetachedEqual(created, WEBHOOK_FIXTURE);
    assertDetachedEqual(updated, UPDATED_WEBHOOK_FIXTURE);
    assertDetachedEqual(listed, LIST_WEBHOOKS_SUCCESS_FIXTURE);
    assertPlainDataEqual(calls, [
        [
            AdminDashboardOperations.createWebhook.method,
            AdminDashboardOperations.createWebhook.path,
            CREATE_WEBHOOK_INPUT_FIXTURE
        ],
        [
            AdminDashboardOperations.updateWebhook.method,
            AdminDashboardOperations.updateWebhook.path.replace(":id", encodeURIComponent(WEBHOOK_FIXTURE.id)),
            { events: [...(UPDATE_WEBHOOK_INPUT_FIXTURE.events ?? [])] }
        ],
        [AdminDashboardOperations.listWebhooks.method, AdminDashboardOperations.listWebhooks.path]
    ]);

    const legacy = { ...WEBHOOK_FIXTURE, url: "http://127.0.0.1/legacy" };
    assertDetachedEqual(
        await createAdminContractClient(async () => legacy).createWebhook(CREATE_WEBHOOK_INPUT_FIXTURE),
        legacy
    );

    const mismatched = { ...UPDATED_WEBHOOK_FIXTURE, id: "different-safe-id" };
    const mismatch = await createAdminContractClient(async () => mismatched)
        .updateWebhook(UPDATE_WEBHOOK_INPUT_FIXTURE)
        .catch(reason => reason as Error);
    assert.ok(mismatch instanceof AdminContractViolationError);
    assert.equal(mismatch.operation, "update-webhook");

    let getterReads = 0;
    const accessorInput = Object.defineProperty({}, "url", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "https://hooks.example.com/private-canary";
        }
    });
    const nonEnumerableInput = { ...CREATE_WEBHOOK_INPUT_FIXTURE };
    Object.defineProperty(nonEnumerableInput, "privateCanary", { value: true, enumerable: false });
    const symbolInput = { ...CREATE_WEBHOOK_INPUT_FIXTURE, [Symbol("PRIVATE_WEBHOOK_SYMBOL")]: true };
    const customPrototypeInput = Object.assign(Object.create({ privateCanary: true }), CREATE_WEBHOOK_INPUT_FIXTURE);
    for (const input of [
        accessorInput,
        new Proxy(
            { ...CREATE_WEBHOOK_INPUT_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_PROXY_CANARY");
                }
            }
        ),
        nonEnumerableInput,
        symbolInput,
        customPrototypeInput
    ]) {
        let transportCalls = 0;
        const error = await createAdminContractClient(async () => {
            transportCalls += 1;
            return WEBHOOK_FIXTURE;
        })
            .createWebhook(input as never)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "create-webhook input");
        assert.equal(error.message, "The server returned an invalid response for create-webhook input");
        assert.equal(transportCalls, 0);
    }
    assert.equal(getterReads, 0);

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({}, "id", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return WEBHOOK_FIXTURE.id;
        }
    });
    const nonEnumerableOutput = { ...WEBHOOK_FIXTURE };
    Object.defineProperty(nonEnumerableOutput, "privateCanary", { value: true, enumerable: false });
    const symbolOutput = { ...WEBHOOK_FIXTURE, [Symbol("PRIVATE_WEBHOOK_OUTPUT")]: true };
    const customPrototypeOutput = Object.assign(Object.create({ privateCanary: true }), WEBHOOK_FIXTURE);
    for (const output of [
        accessorOutput,
        new Proxy(
            { ...WEBHOOK_FIXTURE },
            {
                ownKeys() {
                    throw new Error("PRIVATE_OUTPUT_PROXY");
                }
            }
        ),
        nonEnumerableOutput,
        symbolOutput,
        customPrototypeOutput
    ]) {
        const error = await createAdminContractClient(async () => output)
            .createWebhook(CREATE_WEBHOOK_INPUT_FIXTURE)
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "create-webhook");
        assert.equal(error.message, "The server returned an invalid response for create-webhook");
    }
    assert.equal(outputGetterReads, 0);

    const synchronousFailure = new Error("synchronous webhook transport failure");
    const rejection = createAdminContractClient(() => {
        throw synchronousFailure;
    }).createWebhook(CREATE_WEBHOOK_INPUT_FIXTURE);
    await assert.rejects(rejection, error => error === synchronousFailure);
});

test("runtime identity is an exact three-state detached plain-data contract", async () => {
    assert.deepEqual(AdminDashboardRoutes.getRuntimeIdentity, {
        name: "admin-get-runtime-identity",
        method: "GET",
        path: "/api/v1/system/identity"
    });
    assert.equal(AdminDashboardOperations.getRuntimeIdentity.outputSchema, RuntimeIdentityResultSchema);

    const validValues = [
        RUNTIME_IDENTITY_DETECTED_FIXTURE,
        {
            computerId: "bluebubbles-mac.local",
            imessageAccount: { status: "not_detected" as const }
        },
        {
            computerId: "bluebubbles-mac.local",
            imessageAccount: { status: "unavailable" as const }
        },
        {
            computerId: "m".repeat(RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH),
            imessageAccount: {
                status: "detected" as const,
                address: "a".repeat(RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH)
            }
        }
    ];
    for (const value of validValues) {
        assert.deepEqual(RuntimeIdentityResultSchema.parse(value), value);
        const result = await createAdminContractClient(async () => value).getRuntimeIdentity();
        assertDetachedEqual(result, value);
        assert.notEqual(result, value);
        assert.notEqual(result.imessageAccount, value.imessageAccount);
    }

    const invalidValues: unknown[] = [
        { ...RUNTIME_IDENTITY_DETECTED_FIXTURE, computerId: "" },
        {
            ...RUNTIME_IDENTITY_DETECTED_FIXTURE,
            computerId: "m".repeat(RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH + 1)
        },
        { ...RUNTIME_IDENTITY_DETECTED_FIXTURE, privateUsername: "PRIVATE_IDENTITY_CANARY" },
        { computerId: "mac.local", imessageAccount: { status: "detected" } },
        { computerId: "mac.local", imessageAccount: { status: "detected", address: "" } },
        { computerId: "mac.local", imessageAccount: { status: "detected", address: 42 } },
        {
            computerId: "mac.local",
            imessageAccount: {
                status: "detected",
                address: "a".repeat(RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH + 1)
            }
        },
        { computerId: "mac.local", imessageAccount: { status: "unknown" } },
        {
            computerId: "mac.local",
            imessageAccount: { status: "not_detected", address: "person@example.test" }
        },
        {
            computerId: "mac.local",
            imessageAccount: { status: "unavailable", privateAddress: "PRIVATE_IDENTITY_CANARY" }
        }
    ];
    for (const value of invalidValues) {
        assert.equal(RuntimeIdentityResultSchema.safeParse(value).success, false);
        const error = await createAdminContractClient(async () => value)
            .getRuntimeIdentity()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-get-runtime-identity");
        assert.equal(error.message, "The server returned an invalid response for admin-get-runtime-identity");
        assert.doesNotMatch(error.message, /PRIVATE_IDENTITY/);
    }

    const mutable = structuredClone(RUNTIME_IDENTITY_DETECTED_FIXTURE);
    const snapshot = await createAdminContractClient(async () => mutable).getRuntimeIdentity();
    mutable.computerId = "changed-after-validation";
    if (mutable.imessageAccount.status === "detected") {
        mutable.imessageAccount.address = "changed-after-validation@example.test";
    }
    assertDetachedEqual(snapshot, RUNTIME_IDENTITY_DETECTED_FIXTURE);

    let getterReads = 0;
    const accessorAccount = Object.defineProperty({ status: "detected" }, "address", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_IDENTITY_ACCESSOR_CANARY";
        }
    });
    const customPrototype = Object.assign(
        Object.create({ privateUsername: "PRIVATE_IDENTITY_PROTOTYPE_CANARY" }),
        RUNTIME_IDENTITY_DETECTED_FIXTURE
    );
    for (const value of [{ computerId: "mac.local", imessageAccount: accessorAccount }, customPrototype]) {
        const error = await createAdminContractClient(async () => value)
            .getRuntimeIdentity()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-get-runtime-identity");
        assert.doesNotMatch(error.message, /PRIVATE_IDENTITY/);
    }
    assert.equal(getterReads, 0, "runtime identity accessors are rejected without evaluation");

    const calls: unknown[][] = [];
    const exactRouteClient = createAdminContractClient(async (...args) => {
        calls.push(args);
        return { computerId: "mac.local", imessageAccount: { status: "unavailable" } };
    });
    await exactRouteClient.getRuntimeIdentity();
    assert.deepEqual(calls, [["GET", "/api/v1/system/identity"]]);
});

test("keep-awake status is an exact detached eight-state contract with a strict reconcile request", async () => {
    assert.deepEqual(AdminDashboardRoutes.getKeepAwakeStatus, {
        name: "admin-get-keep-awake-status",
        method: "GET",
        path: "/api/v1/system/keep-awake/status"
    });
    assert.deepEqual(AdminDashboardRoutes.reconcileKeepAwake, {
        name: "admin-reconcile-keep-awake",
        method: "POST",
        path: "/api/v1/admin/system/keep-awake/reconcile"
    });
    assert.equal(AdminDashboardOperations.getKeepAwakeStatus.outputSchema, KeepAwakeRuntimeStatusSchema);
    assert.equal(AdminDashboardOperations.reconcileKeepAwake.inputSchema, ReconcileKeepAwakeInputSchema);
    assert.equal(AdminDashboardOperations.reconcileKeepAwake.outputSchema, KeepAwakeRuntimeStatusSchema);
    assert.deepEqual(ReconcileKeepAwakeInputSchema.parse({}), {});
    for (const input of [[], null, { pid: 42 }, { force: true }]) {
        assert.equal(ReconcileKeepAwakeInputSchema.safeParse(input).success, false);
    }

    for (const configuredEnabled of [false, true]) {
        for (const state of KEEP_AWAKE_RUNTIME_STATES) {
            const value = { configuredEnabled, state };
            assert.deepEqual(KeepAwakeRuntimeStatusSchema.parse(value), value);
            const result = await createAdminContractClient(async () => value).getKeepAwakeStatus();
            assertDetachedEqual(result, value);
            assert.notEqual(result, value);
        }
    }

    const invalidValues: unknown[] = [
        {},
        { configuredEnabled: false },
        { configuredEnabled: "false", state: "disabled" },
        { configuredEnabled: false, state: "unknown" },
        { configuredEnabled: false, state: "disabled", pid: 42 },
        { configuredEnabled: true, state: "failed", rawError: "PRIVATE_KEEP_AWAKE_ERROR" },
        { configuredEnabled: true, state: "running", executablePath: "/private/caffeinate" }
    ];
    for (const value of invalidValues) {
        assert.equal(KeepAwakeRuntimeStatusSchema.safeParse(value).success, false);
        for (const [operation, read] of [
            [
                "admin-get-keep-awake-status",
                (client: ReturnType<typeof createAdminContractClient>) => client.getKeepAwakeStatus()
            ],
            [
                "admin-reconcile-keep-awake",
                (client: ReturnType<typeof createAdminContractClient>) => client.reconcileKeepAwake()
            ]
        ] as const) {
            const error = await read(createAdminContractClient(async () => value)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.equal(error.message, `The server returned an invalid response for ${operation}`);
            assert.doesNotMatch(error.message, /PRIVATE_KEEP_AWAKE|caffeinate|\/private/);
        }
    }

    let getterReads = 0;
    const accessorStatus = Object.defineProperty({ configuredEnabled: true }, "state", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_KEEP_AWAKE_ACCESSOR";
        }
    });
    const symbolStatus = { ...KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE } as Record<string | symbol, unknown>;
    symbolStatus[Symbol("PRIVATE_KEEP_AWAKE_SYMBOL")] = true;
    const nonEnumerableStatus = { ...KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE };
    Object.defineProperty(nonEnumerableStatus, "privateDetail", {
        enumerable: false,
        value: "PRIVATE_KEEP_AWAKE_NON_ENUMERABLE"
    });
    const customPrototypeStatus = Object.assign(
        Object.create({ privateDetail: "PRIVATE_KEEP_AWAKE_PROTOTYPE" }),
        KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE
    );
    for (const value of [accessorStatus, symbolStatus, nonEnumerableStatus, customPrototypeStatus]) {
        const error = await createAdminContractClient(async () => value)
            .getKeepAwakeStatus()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-get-keep-awake-status");
        assert.doesNotMatch(error.message, /PRIVATE_KEEP_AWAKE/);
    }
    assert.equal(getterReads, 0, "keep-awake accessors are rejected without evaluation");

    const mutable = { configuredEnabled: true, state: "running" as const };
    const snapshot = await createAdminContractClient(async () => mutable).getKeepAwakeStatus();
    mutable.configuredEnabled = false;
    assertDetachedEqual(snapshot, KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE);

    const calls: unknown[][] = [];
    const client = createAdminContractClient(async (...args) => {
        calls.push(args);
        return args[0] === "GET"
            ? KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE
            : KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE;
    });
    await client.getKeepAwakeStatus();
    await client.reconcileKeepAwake();
    await client.reconcileKeepAwake();
    assert.deepEqual(calls, [
        ["GET", "/api/v1/system/keep-awake/status"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile", {}],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile", {}]
    ]);
    assert.notEqual(calls[1]?.[2], calls[2]?.[2], "reconcile creates a fresh empty body per call");
});

test("Auto Start status is an exact detached seven-state relational read/reconcile contract", async () => {
    assert.deepEqual(AdminDashboardRoutes.getAutoStartStatus, {
        name: "admin-get-auto-start-status",
        method: "GET",
        path: "/api/v1/system/auto-start/status"
    });
    assert.deepEqual(AdminDashboardRoutes.reconcileAutoStart, {
        name: "admin-reconcile-auto-start",
        method: "POST",
        path: "/api/v1/admin/system/auto-start/reconcile"
    });
    assert.equal(AdminDashboardOperations.getAutoStartStatus.outputSchema, AutoStartRuntimeStatusSchema);
    assert.equal(AdminDashboardOperations.reconcileAutoStart.inputSchema, ReconcileAutoStartInputSchema);
    assert.equal(AdminDashboardOperations.reconcileAutoStart.outputSchema, AutoStartRuntimeStatusSchema);
    assert.deepEqual(ReconcileAutoStartInputSchema.parse({}), {});
    for (const input of [[], null, { force: true }, { method: "login-item" }]) {
        assert.equal(ReconcileAutoStartInputSchema.safeParse(input).success, false);
    }

    for (const configuredMethod of [null, "login-item", "unset"] as const) {
        for (const state of AUTO_START_RUNTIME_STATES) {
            const value = { configuredMethod, state };
            const allowed =
                configuredMethod === null
                    ? state === "not_reconciled"
                    : configuredMethod === "login-item"
                      ? state === "reconciling" ||
                        state === "enabled_next_login" ||
                        state === "program_unavailable" ||
                        state === "failed" ||
                        state === "outcome_unconfirmed"
                      : state === "reconciling" ||
                        state === "disabled_next_login" ||
                        state === "failed" ||
                        state === "outcome_unconfirmed";
            assert.equal(
                AutoStartRuntimeStatusSchema.safeParse(value).success,
                allowed,
                `${String(configuredMethod)} / ${state}`
            );
            for (const [operation, read] of [
                [
                    "admin-get-auto-start-status",
                    (client: ReturnType<typeof createAdminContractClient>) => client.getAutoStartStatus()
                ],
                [
                    "admin-reconcile-auto-start",
                    (client: ReturnType<typeof createAdminContractClient>) => client.reconcileAutoStart()
                ]
            ] as const) {
                const result = read(createAdminContractClient(async () => value));
                if (allowed) {
                    const snapshot = await result;
                    assertDetachedEqual(snapshot, value);
                    assert.notEqual(snapshot, value);
                } else {
                    const error = await result.catch(reason => reason as Error);
                    assert.ok(error instanceof AdminContractViolationError);
                    assert.equal(error.operation, operation);
                    assert.equal(error.message, `The server returned an invalid response for ${operation}`);
                }
            }
        }
    }

    const invalidValues: unknown[] = [
        {},
        { configuredMethod: "unset" },
        { configuredMethod: "private", state: "failed" },
        { configuredMethod: "unset", state: "private" },
        {
            configuredMethod: "login-item",
            state: "enabled_next_login",
            plistPath: "/Users/private/Library/LaunchAgents/PRIVATE.plist"
        },
        {
            configuredMethod: "login-item",
            state: "failed",
            rawError: "PRIVATE_AUTO_START_ERROR"
        }
    ];
    for (const value of invalidValues) {
        assert.equal(AutoStartRuntimeStatusSchema.safeParse(value).success, false);
        for (const [operation, read] of [
            [
                "admin-get-auto-start-status",
                (client: ReturnType<typeof createAdminContractClient>) => client.getAutoStartStatus()
            ],
            [
                "admin-reconcile-auto-start",
                (client: ReturnType<typeof createAdminContractClient>) => client.reconcileAutoStart()
            ]
        ] as const) {
            const error = await read(createAdminContractClient(async () => value)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.equal(error.message, `The server returned an invalid response for ${operation}`);
            assert.doesNotMatch(error.message, /PRIVATE_AUTO_START|LaunchAgents|plist/);
        }
    }

    let getterReads = 0;
    const accessorStatus = Object.defineProperty({ configuredMethod: "unset" }, "state", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "PRIVATE_AUTO_START_ACCESSOR";
        }
    });
    const symbolStatus = { ...AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE } as Record<string | symbol, unknown>;
    symbolStatus[Symbol("PRIVATE_AUTO_START_SYMBOL")] = true;
    const nonEnumerableStatus = { ...AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE };
    Object.defineProperty(nonEnumerableStatus, "privatePath", {
        enumerable: false,
        value: "PRIVATE_AUTO_START_NON_ENUMERABLE"
    });
    const customPrototypeStatus = Object.assign(
        Object.create({ privatePath: "PRIVATE_AUTO_START_PROTOTYPE" }),
        AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE
    );
    for (const value of [accessorStatus, symbolStatus, nonEnumerableStatus, customPrototypeStatus]) {
        for (const [operation, read] of [
            [
                "admin-get-auto-start-status",
                (client: ReturnType<typeof createAdminContractClient>) => client.getAutoStartStatus()
            ],
            [
                "admin-reconcile-auto-start",
                (client: ReturnType<typeof createAdminContractClient>) => client.reconcileAutoStart()
            ]
        ] as const) {
            const error = await read(createAdminContractClient(async () => value)).catch(reason => reason as Error);
            assert.ok(error instanceof AdminContractViolationError);
            assert.equal(error.operation, operation);
            assert.doesNotMatch(error.message, /PRIVATE_AUTO_START/);
        }
    }
    assert.equal(getterReads, 0, "Auto Start status accessors are rejected without evaluation");

    const mutable = { ...AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE };
    const detachedClient = createAdminContractClient(async () => mutable);
    const readSnapshot = await detachedClient.getAutoStartStatus();
    const reconcileSnapshot = await detachedClient.reconcileAutoStart();
    mutable.state = "failed";
    assertDetachedEqual(readSnapshot, AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);
    assertDetachedEqual(reconcileSnapshot, AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE);

    const calls: unknown[][] = [];
    const exactRouteClient = createAdminContractClient(async (...args) => {
        calls.push(args);
        return AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE;
    });
    await exactRouteClient.getAutoStartStatus();
    await exactRouteClient.reconcileAutoStart();
    await exactRouteClient.reconcileAutoStart();
    assert.deepEqual(calls, [
        ["GET", "/api/v1/system/auto-start/status"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile", {}],
        ["POST", "/api/v1/admin/system/auto-start/reconcile", {}]
    ]);
    assert.notEqual(calls[1]?.[2], calls[2]?.[2], "reconcile creates a fresh empty body per call");
});

test("status reads are strict detached plain-data contracts with fixed non-reflective failures", async () => {
    for (const value of [
        { ...ENVIRONMENT_INFO_FIXTURE, version: "" },
        { ...ENVIRONMENT_INFO_FIXTURE, privatePath: "PRIVATE_ENVIRONMENT_CANARY" }
    ]) {
        assert.equal(EnvironmentInfoSchema.safeParse(value).success, false);
    }
    for (const value of [
        { ...FCM_STATUS_CONFIGURED_FIXTURE, clientEmail: null },
        { configured: true, projectId: null, clientEmail: null, oauthClientConfigured: false },
        { ...FCM_STATUS_CONFIGURED_FIXTURE, privateKey: "PRIVATE_FCM_KEY_CANARY" }
    ]) {
        assert.equal(FcmStatusSchema.safeParse(value).success, false);
    }
    for (const value of [
        { ...WEBPUSH_STATUS_CONFIGURED_FIXTURE, publicKey: null },
        { ...WEBPUSH_STATUS_CONFIGURED_FIXTURE, vapidPrivateKey: "PRIVATE_VAPID_KEY_CANARY" }
    ]) {
        assert.equal(WebPushStatusSchema.safeParse(value).success, false);
    }

    const mutableEnvironment = { ...ENVIRONMENT_INFO_FIXTURE };
    const mutableFcm = { ...FCM_STATUS_DISABLED_RETAINED_FIXTURE };
    const mutableWebPush = { ...WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE };
    const detachedClient = createAdminContractClient(async (method, path) => {
        const key = operationKey({ method, path });
        if (key === operationKey(AdminDashboardOperations.getEnvironment)) return mutableEnvironment;
        if (key === operationKey(AdminDashboardOperations.getFcmStatus)) return mutableFcm;
        if (key === operationKey(AdminDashboardOperations.getWebPushStatus)) return mutableWebPush;
        throw new Error("unexpected transport call");
    });
    const environmentSnapshot = await detachedClient.getEnvironment();
    const fcmSnapshot = await detachedClient.getFcmStatus();
    const webPushSnapshot = await detachedClient.getWebPushStatus();
    mutableEnvironment.version = "changed-after-validation";
    mutableFcm.projectId = "changed-after-validation";
    mutableWebPush.publicKey = "changed-after-validation";
    assertDetachedEqual(environmentSnapshot, ENVIRONMENT_INFO_FIXTURE);
    assertDetachedEqual(fcmSnapshot, FCM_STATUS_DISABLED_RETAINED_FIXTURE);
    assertDetachedEqual(webPushSnapshot, WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE);

    let getterReads = 0;
    const accessorEnvironment = Object.defineProperty(
        {
            platform: ENVIRONMENT_INFO_FIXTURE.platform,
            node: ENVIRONMENT_INFO_FIXTURE.node,
            findmyNeedsKeys: ENVIRONMENT_INFO_FIXTURE.findmyNeedsKeys,
            isMinMonterey: ENVIRONMENT_INFO_FIXTURE.isMinMonterey
        },
        "version",
        {
            enumerable: true,
            get() {
                getterReads += 1;
                return ENVIRONMENT_INFO_FIXTURE.version;
            }
        }
    );
    const nonEnumerableEnvironment = { ...ENVIRONMENT_INFO_FIXTURE };
    Object.defineProperty(nonEnumerableEnvironment, "privatePath", {
        enumerable: false,
        value: "PRIVATE_NONENUMERABLE_CANARY"
    });
    const symbolWebPush = { ...WEBPUSH_STATUS_CONFIGURED_FIXTURE };
    Object.assign(symbolWebPush, { [Symbol("PRIVATE_WEBPUSH_SYMBOL_CANARY")]: true });
    const customPrototypeFcm = Object.assign(
        Object.create({ privateKey: "PRIVATE_FCM_PROTOTYPE_CANARY" }),
        FCM_STATUS_CONFIGURED_FIXTURE
    );
    const hostileCases: Array<{
        operation: string;
        read: (client: ReturnType<typeof createAdminContractClient>) => Promise<unknown>;
        value: unknown;
    }> = [
        { operation: "admin-get-environment", read: client => client.getEnvironment(), value: accessorEnvironment },
        {
            operation: "admin-get-environment",
            read: client => client.getEnvironment(),
            value: nonEnumerableEnvironment
        },
        { operation: "admin-get-fcm-status", read: client => client.getFcmStatus(), value: customPrototypeFcm },
        {
            operation: "admin-get-vapid-status",
            read: client => client.getWebPushStatus(),
            value: symbolWebPush
        },
        {
            operation: "admin-get-vapid-status",
            read: client => client.getWebPushStatus(),
            value: { ...WEBPUSH_STATUS_CONFIGURED_FIXTURE, vapidPrivateKey: "PRIVATE_VAPID_KEY_CANARY" }
        }
    ];
    for (const { operation, read, value } of hostileCases) {
        const error = await read(createAdminContractClient(async () => value)).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, operation);
        assert.equal(error.message, `The server returned an invalid response for ${operation}`);
        assert.doesNotMatch(error.message, /PRIVATE_|changed-after-validation/);
    }
    assert.equal(getterReads, 0, "status accessors are rejected without evaluation");
});

test("attachment cache results are safe integers, exact detached data, and fail closed privately", async () => {
    assert.deepEqual(
        AttachmentCacheInfoSchema.parse({ count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }),
        { count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }
    );
    assert.deepEqual(
        AttachmentCacheClearResultSchema.parse({
            removed: Number.MAX_SAFE_INTEGER,
            bytesFreed: Number.MAX_SAFE_INTEGER,
            remaining: { count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }
        }),
        {
            removed: Number.MAX_SAFE_INTEGER,
            bytesFreed: Number.MAX_SAFE_INTEGER,
            remaining: { count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }
        }
    );
    const invalidInfo = [
        { count: -1, size: 18 },
        { count: Number.MAX_SAFE_INTEGER + 1, size: 18 },
        { count: 0, size: 1 },
        { count: 2, size: 18, path: "PRIVATE_CACHE_PATH_CANARY" }
    ];
    const invalidClear = [
        { removed: -1, bytesFreed: 18, remaining: { count: 0, size: 0 } },
        { removed: 2, bytesFreed: Number.MAX_SAFE_INTEGER + 1, remaining: { count: 0, size: 0 } },
        { removed: 0, bytesFreed: 1, remaining: { count: 0, size: 0 } },
        {
            removed: 2,
            bytesFreed: 18,
            remaining: { count: 0, size: 0, file: "PRIVATE_CACHE_FILE_CANARY" }
        }
    ];
    for (const value of invalidInfo) {
        assert.equal(AttachmentCacheInfoSchema.safeParse(value).success, false);
        const error = await createAdminContractClient(async () => value)
            .getAttachmentCacheInfo()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "attachment-cache-info");
        assert.doesNotMatch(error.message, /PRIVATE_CACHE/);
    }
    for (const value of invalidClear) {
        assert.equal(AttachmentCacheClearResultSchema.safeParse(value).success, false);
        const error = await createAdminContractClient(async () => value)
            .clearAttachmentCache()
            .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "attachment-cache-clear");
        assert.doesNotMatch(error.message, /PRIVATE_CACHE/);
    }

    for (const value of [
        { count: 1, size: 0 },
        { count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }
    ]) {
        assertDetachedEqual(await createAdminContractClient(async () => value).getAttachmentCacheInfo(), value);
    }
    for (const value of [
        { removed: 1, bytesFreed: 0, remaining: { count: 0, size: 0 } },
        {
            removed: Number.MAX_SAFE_INTEGER,
            bytesFreed: Number.MAX_SAFE_INTEGER,
            remaining: { count: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER }
        }
    ]) {
        assertDetachedEqual(await createAdminContractClient(async () => value).clearAttachmentCache(), value);
    }

    const mutableInfo = { ...ATTACHMENT_CACHE_INFO_FIXTURE };
    const mutableClear = structuredClone(ATTACHMENT_CACHE_CLEAR_FIXTURE);
    const detachedClient = createAdminContractClient(async (method, path) =>
        operationKey({ method, path }) === operationKey(AdminDashboardOperations.getAttachmentCacheInfo)
            ? mutableInfo
            : mutableClear
    );
    const infoSnapshot = await detachedClient.getAttachmentCacheInfo();
    const clearSnapshot = await detachedClient.clearAttachmentCache();
    mutableInfo.count = 99;
    mutableClear.remaining.size = 99;
    assertDetachedEqual(infoSnapshot, ATTACHMENT_CACHE_INFO_FIXTURE);
    assertDetachedEqual(clearSnapshot, ATTACHMENT_CACHE_CLEAR_FIXTURE);

    let getterReads = 0;
    const accessorInfo = Object.defineProperty({ size: 18 }, "count", {
        enumerable: true,
        get() {
            getterReads += 1;
            return 2;
        }
    });
    const symbolInfo = { ...ATTACHMENT_CACHE_INFO_FIXTURE };
    Object.assign(symbolInfo, { [Symbol("PRIVATE_CACHE_SYMBOL_CANARY")]: true });
    const nonEnumerableClear = structuredClone(ATTACHMENT_CACHE_CLEAR_FIXTURE);
    Object.defineProperty(nonEnumerableClear, "privatePath", {
        enumerable: false,
        value: "PRIVATE_CACHE_NONENUMERABLE_CANARY"
    });
    const customPrototypeClear = Object.assign(
        Object.create({ privatePath: "PRIVATE_CACHE_PROTOTYPE_CANARY" }),
        ATTACHMENT_CACHE_CLEAR_FIXTURE
    );
    const hostileCases = [
        {
            operation: "attachment-cache-info",
            read: (client: ReturnType<typeof createAdminContractClient>) => client.getAttachmentCacheInfo(),
            value: accessorInfo
        },
        {
            operation: "attachment-cache-info",
            read: (client: ReturnType<typeof createAdminContractClient>) => client.getAttachmentCacheInfo(),
            value: symbolInfo
        },
        {
            operation: "attachment-cache-clear",
            read: (client: ReturnType<typeof createAdminContractClient>) => client.clearAttachmentCache(),
            value: new Proxy(
                { ...ATTACHMENT_CACHE_CLEAR_FIXTURE },
                {
                    ownKeys() {
                        throw new Error("PRIVATE_CACHE_PROXY_CANARY");
                    }
                }
            )
        },
        {
            operation: "attachment-cache-clear",
            read: (client: ReturnType<typeof createAdminContractClient>) => client.clearAttachmentCache(),
            value: nonEnumerableClear
        },
        {
            operation: "attachment-cache-clear",
            read: (client: ReturnType<typeof createAdminContractClient>) => client.clearAttachmentCache(),
            value: customPrototypeClear
        }
    ];
    for (const { operation, read, value } of hostileCases) {
        const error = await read(createAdminContractClient(async () => value)).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, operation);
        assert.equal(error.message, `The server returned an invalid response for ${operation}`);
        assert.doesNotMatch(error.message, /PRIVATE_CACHE/);
    }
    assert.equal(getterReads, 0, "cache accessors are rejected without evaluation");
});

test("LAN activation accepts only the exact private restart-required result", async () => {
    for (const value of [
        { ...ACTIVATE_LAN_SUCCESS_FIXTURE, restartRequired: false },
        { ...ACTIVATE_LAN_SUCCESS_FIXTURE, serverAddress: "http://8.8.8.8:1234" },
        { ...ACTIVATE_LAN_SUCCESS_FIXTURE, serverAddress: "http://192.168.001.2:1234" },
        { ...ACTIVATE_LAN_SUCCESS_FIXTURE, privateDetail: "PRIVATE_LAN_CANARY" }
    ]) {
        assert.equal(ActivateLanResultSchema.safeParse(value).success, false);
        const client = createAdminContractClient(async () => value);
        const error = await client.activateLan().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.doesNotMatch(error.message, /PRIVATE_LAN_CANARY|8\.8\.8\.8/);
    }
});

test("Cloudflare contracts accept every truthful service state and reject drift or contradictions", async () => {
    const accepted = [
        { ok: true, changed: false, message: "Cloudflare DDNS is disabled" },
        { ok: true, changed: false, ip: "8.8.8.8", record: "bb.example.com", message: "already current" },
        { ok: true, changed: true, ip: "8.8.4.4", record: "bb.example.com", message: "updated" },
        {
            ok: true,
            changed: true,
            ip: "8.8.4.4",
            previous: "1.1.1.1",
            record: "bb.example.com",
            message: "updated"
        },
        { ok: false, changed: false, message: "request failed" },
        { ok: false, changed: true, message: "previous settings were updated" }
    ] as const;
    for (const value of accepted) {
        assert.deepEqual(CloudflareDdnsSyncResultSchema.parse(value), value);
    }

    for (const value of [{ ip: "192.168.1.2" }, { ip: "008.008.008.008" }, { ip: "8.8.8.8", extra: true }]) {
        assert.equal(PublicIpResultSchema.safeParse(value).success, false);
    }
    for (const value of [
        { ok: false, changed: false, ip: "8.8.8.8", message: "failed" },
        { ok: false, changed: true, record: "bb.example.com", message: "changed" },
        { ok: true, changed: true, record: "bb.example.com", message: "missing IP" },
        { ok: true, changed: false, previous: "1.1.1.1", message: "impossible previous" },
        { ok: true, changed: false, ip: "10.0.0.1", record: "bb.example.com", message: "private" },
        { ok: true, changed: false, message: "ok", privateToken: "PRIVATE_EXTRA_CANARY" }
    ]) {
        assert.equal(CloudflareDdnsSyncResultSchema.safeParse(value).success, false);
    }

    const responses = [
        PUBLIC_IP_SUCCESS_FIXTURE,
        CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE,
        { ip: "10.0.0.1" },
        { ok: false, changed: false, message: "failed", privateToken: "PRIVATE_RESPONSE_CANARY" }
    ];
    const client = createAdminContractClient(async () => responses.shift());
    const publicResult = await client.getPublicIp();
    const syncResult = await client.syncCloudflareDdns();
    assertDetachedEqual(publicResult, PUBLIC_IP_SUCCESS_FIXTURE);
    assertDetachedEqual(syncResult, CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE);
    await assert.rejects(() => client.getPublicIp(), AdminContractViolationError);
    const error = await client.syncCloudflareDdns().catch(reason => reason as Error);
    assert.ok(error instanceof AdminContractViolationError);
    assert.doesNotMatch(error.message, /PRIVATE_RESPONSE_CANARY/);
});

test("FCM contracts detach secrets, reject drift, and keep every accepted consent URL openable", async () => {
    assert.equal(START_FIREBASE_SETUP_SUCCESS_FIXTURE.success, true);
    if (!START_FIREBASE_SETUP_SUCCESS_FIXTURE.success) throw new Error("invalid success fixture");
    const fixtureConsentUrl = START_FIREBASE_SETUP_SUCCESS_FIXTURE.url;
    const worstCaseId = "A".repeat(1_024);
    assert.deepEqual(SetFcmOAuthClientInputSchema.parse({ clientId: worstCaseId }), {
        clientId: worstCaseId
    });
    assert.deepEqual(SetFcmOAuthClientInputSchema.parse({ clientSecret: "S".repeat(4_096) }), {
        clientSecret: "S".repeat(4_096)
    });
    assert.equal(SetFcmOAuthClientInputSchema.safeParse({ clientSecret: "S".repeat(4_097) }).success, false);
    assert.equal(
        SetFcmOAuthClientInputSchema.safeParse({ clientSecret: "é".repeat(4_096) }).success,
        true,
        "the established schema convention bounds JavaScript characters, not encoded bytes"
    );
    assert.equal(SetFcmOAuthClientInputSchema.safeParse({ clientSecret: "é".repeat(4_097) }).success, false);
    for (const clientId of ["A".repeat(1_025), "client!punctuation", "client\ncontrol", "client-é"] as const) {
        assert.equal(SetFcmOAuthClientInputSchema.safeParse({ clientId }).success, false);
    }

    let expectedConsentUrl = "";
    const client = createAdminContractClient(async (method, path, body) => {
        if (path === AdminDashboardOperations.startFirebaseSetup.path) {
            const url = new URL(fixtureConsentUrl);
            url.searchParams.set("client_id", worstCaseId);
            assert.ok(new TextEncoder().encode(url.toString()).byteLength <= 2_048);
            expectedConsentUrl = url.toString();
            return { success: true, url: expectedConsentUrl };
        }
        if (path === AdminDashboardOperations.setFcmServiceAccount.path) {
            assertPlainDataEqual(body, {
                projectId: "project",
                clientEmail: "firebase@example.test",
                privateKey: "PRIVATE_FCM_INPUT_CANARY"
            });
            return {
                success: true,
                projectId: "project",
                clientEmail: "firebase@example.test"
            };
        }
        throw new Error(`unexpected ${method} ${path}`);
    });
    await assert.rejects(
        () => client.setFcmOAuthClient({ clientId: "A".repeat(1_025) }),
        (error: unknown) =>
            error instanceof AdminContractViolationError && error.operation === "admin-set-fcm-oauth-client input"
    );
    await assert.rejects(
        () => client.setFcmOAuthClient({ clientSecret: "S".repeat(4_097) }),
        (error: unknown) =>
            error instanceof AdminContractViolationError && error.operation === "admin-set-fcm-oauth-client input"
    );
    assertDetachedEqual(await client.startFirebaseSetup(), {
        success: true,
        url: expectedConsentUrl
    });
    assertDetachedEqual(
        await client.setFcmServiceAccount({
            projectId: "project",
            clientEmail: "firebase@example.test",
            privateKey: "PRIVATE_FCM_INPUT_CANARY"
        }),
        { success: true, projectId: "project", clientEmail: "firebase@example.test" }
    );

    for (const malformed of [
        { success: true, projectId: "project", clientEmail: "firebase@example.test", privateKey: "PRIVATE" },
        { success: true, url: "https://attacker.example/consent" }
    ]) {
        const malformedClient = createAdminContractClient(async () => malformed);
        const error = malformed.url
            ? await malformedClient.startFirebaseSetup().catch(reason => reason as Error)
            : await malformedClient
                  .setFcmServiceAccount({
                      projectId: "project",
                      clientEmail: "firebase@example.test",
                      privateKey: "PRIVATE_FCM_INPUT_CANARY"
                  })
                  .catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.doesNotMatch(String(error), /PRIVATE|attacker/);
    }

    for (const providerError of ["PRIVATE_PROVIDER_ERROR", "Google sign-in was cancelled or denied."]) {
        const statusClient = createAdminContractClient(async () => ({
            status: "error",
            error: providerError
        }));
        const status = await statusClient.getFirebaseSetupStatus();
        assert.deepEqual(status, { status: "error", error: FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE });
        assert.doesNotMatch(JSON.stringify(status), /PRIVATE_PROVIDER_ERROR|cancelled or denied/);
    }

    for (const malformedError of [
        { status: "error", error: "" },
        { status: "error", error: "E".repeat(513) },
        { status: "error", error: 503 },
        { status: "error", error: "bounded", privateKey: "PRIVATE_EXTRA" }
    ]) {
        const statusClient = createAdminContractClient(async () => malformedError);
        await assert.rejects(
            () => statusClient.getFirebaseSetupStatus(),
            (error: unknown) =>
                error instanceof AdminContractViolationError && error.operation === "admin-get-firebase-setup-status"
        );
    }
});

test("Web Push contracts normalize inputs and reject response drift without exposing private keys", async () => {
    assert.deepEqual(GenerateVapidKeysInputSchema.parse({ subject: "  mailto:push@example.test  " }), {
        subject: "mailto:push@example.test"
    });
    assert.deepEqual(SetWebPushSubjectInputSchema.parse({ subject: "  https://example.test/push  " }), {
        subject: "https://example.test/push"
    });
    for (const invalid of [
        { subject: "http://example.test" },
        { subject: "mailto:%2Eowner@example.test" },
        { subject: "mailto:owner@example.test", extra: "PRIVATE_INPUT_CANARY" }
    ]) {
        assert.equal(GenerateVapidKeysInputSchema.safeParse(invalid).success, false);
    }

    const client = createAdminContractClient(async () => ({
        success: true,
        publicKey: "PUBLIC",
        privateKey: "VAPID_PRIVATE_KEY_CANARY"
    }));
    const error = await client.generateVapidKeys().catch(reason => reason as Error);
    assert.ok(error instanceof AdminContractViolationError);
    assert.equal(error.message, "The server returned an invalid response for admin-generate-vapid-keys");
    assert.doesNotMatch(String(error), /VAPID_PRIVATE_KEY_CANARY/);
});

test("runtime-status contracts reject shape drift and keep browser results detached", async () => {
    const malformed = new Map<string, unknown>([
        [
            operationKey(AdminDashboardOperations.getPermissions),
            [{ name: "Full Disk Access", pass: true, detail: "PRIVATE_PERMISSION_CANARY" }]
        ],
        [operationKey(AdminDashboardOperations.getPrivateApiRequirements), [{ name: "Helper connected", pass: false }]],
        [
            operationKey(AdminDashboardOperations.getPrivateApiStatus),
            {
                ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
                helperPath: "PRIVATE_HELPER_PATH_CANARY"
            }
        ]
    ]);
    const malformedClient = createAdminContractClient(async (method, path) =>
        malformed.get(operationKey({ method, path }))
    );

    await assert.rejects(() => malformedClient.getPermissions(), AdminContractViolationError);
    await assert.rejects(() => malformedClient.getPrivateApiRequirements(), AdminContractViolationError);
    await assert.rejects(() => malformedClient.getPrivateApiStatus(), AdminContractViolationError);

    for (const invalidStatus of [
        {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            connected: true
        },
        {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            available: true
        },
        {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            ft_available: true
        }
    ]) {
        assert.equal(PrivateApiStatusSchema.safeParse(invalidStatus).success, false);
        const invalidStatusClient = createAdminContractClient(async () => invalidStatus);
        await assert.rejects(() => invalidStatusClient.getPrivateApiStatus(), AdminContractViolationError);
    }

    const sparsePermissions = new Array(1);
    const sparseClient = createAdminContractClient(async () => sparsePermissions);
    await assert.rejects(() => sparseClient.getPermissions(), AdminContractViolationError);

    for (const oversized of [
        [{ name: "n".repeat(129), pass: true }],
        Array.from({ length: 33 }, (_, index) => ({ name: `Permission ${index}`, pass: true }))
    ]) {
        assert.equal(PermissionsResultSchema.safeParse(oversized).success, false);
        const oversizedClient = createAdminContractClient(async () => oversized);
        await assert.rejects(() => oversizedClient.getPermissions(), AdminContractViolationError);
    }

    for (const oversized of [
        [{ name: "n".repeat(129), pass: false, solution: "Review the host setting." }],
        [{ name: "Requirement", pass: false, solution: "s".repeat(2_049) }],
        Array.from({ length: 33 }, (_, index) => ({
            name: `Requirement ${index}`,
            pass: false,
            solution: "Review the host setting."
        }))
    ]) {
        assert.equal(PrivateApiRequirementsResultSchema.safeParse(oversized).success, false);
        const oversizedClient = createAdminContractClient(async () => oversized);
        await assert.rejects(() => oversizedClient.getPrivateApiRequirements(), AdminContractViolationError);
    }

    const response = PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE.map(item => ({ ...item }));
    const client = createAdminContractClient(async () => response);
    const snapshot = await client.getPrivateApiRequirements();
    response[0]!.name = "changed after validation";
    assertDetachedEqual(snapshot, PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE);
});

test("helper reinjection contract is exact, bounded, detached, and non-reflective", async () => {
    const accepted = [
        REINJECT_HELPER_SUCCESS_FIXTURE,
        REINJECT_HELPER_UNAVAILABLE_FIXTURE,
        { success: true, injected: [], skipped: [], unavailable_reason: null }
    ];
    for (const value of accepted) {
        assert.deepEqual(ReinjectHelperResultSchema.parse(value), value);
    }

    const sparseTargets = new Array(1);
    const malformed = [
        { ...REINJECT_HELPER_SUCCESS_FIXTURE, privatePath: "PRIVATE_HELPER_PATH_CANARY" },
        { success: true, injected: ["Unknown"], skipped: [], unavailable_reason: null },
        { success: true, injected: ["Messages", "Messages"], skipped: [], unavailable_reason: null },
        { success: true, injected: ["Messages"], skipped: ["Messages"], unavailable_reason: null },
        { success: true, injected: ["Messages", "FaceTime", "Messages"], skipped: [], unavailable_reason: null },
        { success: true, injected: sparseTargets, skipped: [], unavailable_reason: null },
        { success: true, injected: [], skipped: [], unavailableReason: null },
        { success: false, injected: ["Messages"], skipped: [], unavailable_reason: "trusted_helper_unavailable" },
        { success: false, injected: [], skipped: [], unavailable_reason: null }
    ];
    for (const value of malformed) {
        assert.equal(ReinjectHelperResultSchema.safeParse(value).success, false);
        const client = createAdminContractClient(async () => value);
        const error = await client.reinjectHelper().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-reinject-helper");
        assert.equal(error.message, "The server returned an invalid response for admin-reinject-helper");
        assert.doesNotMatch(error.message, /PRIVATE_HELPER_PATH_CANARY|Unknown/);
    }

    let getterReads = 0;
    for (const hostile of [
        Object.defineProperty({ success: true, skipped: [], unavailable_reason: null }, "injected", {
            enumerable: true,
            get() {
                getterReads += 1;
                return ["Messages"];
            }
        }),
        Object.defineProperty({ success: true, skipped: [], unavailable_reason: null }, "injected", {
            enumerable: true,
            get() {
                throw new Error("PRIVATE_HELPER_GETTER_CANARY");
            }
        }),
        new Proxy(REINJECT_HELPER_SUCCESS_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_HELPER_PROXY_CANARY");
            }
        })
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.reinjectHelper().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.message, "The server returned an invalid response for admin-reinject-helper");
        assert.doesNotMatch(error.message, /PRIVATE_HELPER_(?:GETTER|PROXY)_CANARY/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects accessors without evaluating them");

    const mutable = {
        success: true as const,
        injected: ["Messages" as const],
        skipped: ["FaceTime" as const],
        unavailable_reason: null
    };
    const client = createAdminContractClient(async (_method, _path, body) => {
        assert.deepEqual(body, {});
        return mutable;
    });
    const snapshot = await client.reinjectHelper();
    mutable.injected[0] = "Messages";
    mutable.skipped.length = 0;
    assertDetachedEqual(snapshot, REINJECT_HELPER_SUCCESS_FIXTURE);
});

test("TLS runtime status is exact, relational, detached, and non-reflective", async () => {
    const disabled = {
        configuredEnabled: false,
        configuredPort: 1235,
        configuredMode: "self-signed",
        configuredCertificateSource: "self-signed",
        serving: false,
        boundPort: null,
        effectiveCertificateSource: null,
        certificate: null,
        fallback: false,
        degraded: false,
        restartRequired: false
    } as const;
    const summaryDegraded = {
        ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
        fallback: false,
        certificate: {
            domain: null,
            certExpiry: null,
            issuer: null,
            subjectAltName: null
        }
    };
    const accepted = [
        disabled,
        TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
        TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
        summaryDegraded,
        {
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            configuredMode: "letsencrypt",
            configuredCertificateSource: "custom",
            effectiveCertificateSource: "custom",
            fallback: false,
            degraded: false
        },
        {
            ...disabled,
            configuredEnabled: true,
            restartRequired: true
        },
        {
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            configuredEnabled: false,
            fallback: false,
            degraded: false,
            restartRequired: true
        }
    ];
    for (const value of accepted) {
        assert.deepEqual(TlsRuntimeStatusSchema.parse(value), value);
    }

    const certificate = TLS_RUNTIME_STATUS_FALLBACK_FIXTURE.certificate;
    const malformed = [
        { ...disabled, privateKeyPath: "PRIVATE_TLS_PATH_CANARY" },
        { ...disabled, configuredPort: 0 },
        { ...disabled, configuredPort: 65_536 },
        { ...disabled, configuredMode: "automatic" },
        { ...disabled, configuredCertificateSource: "disk" },
        {
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            configuredMode: "custom",
            fallback: false,
            degraded: false
        },
        {
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            configuredMode: "letsencrypt",
            fallback: false,
            degraded: false
        },
        { ...disabled, serving: true },
        { ...disabled, boundPort: 1235 },
        { ...disabled, effectiveCertificateSource: "self-signed" },
        { ...disabled, certificate },
        { ...disabled, fallback: true, degraded: true },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, effectiveCertificateSource: "letsencrypt" },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, degraded: false },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, certificate: null },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, boundPort: null },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, configuredEnabled: false, restartRequired: false },
        { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, restartRequired: false },
        {
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            configuredPort: 8443,
            fallback: false,
            degraded: false,
            restartRequired: false
        },
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: { ...certificate, certExpiry: "not-an-iso-date" }
        },
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: { ...certificate, certExpiry: "2035-01-02T03:04:05+00:00" }
        },
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: { ...certificate, certExpiry: "+010000-01-02T03:04:05.000Z" }
        },
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: { ...certificate, issuer: "i".repeat(8_193) }
        },
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: { ...certificate, subjectAltName: "s".repeat(32_769) }
        }
    ];
    for (const value of malformed) {
        assert.equal(TlsRuntimeStatusSchema.safeParse(value).success, false);
        const client = createAdminContractClient(async () => value);
        const error = await client.getTlsStatus().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-get-tls-status");
        assert.equal(error.message, "The server returned an invalid response for admin-get-tls-status");
        assert.doesNotMatch(error.message, /PRIVATE_TLS_PATH_CANARY|not-an-iso-date/);
    }

    let getterReads = 0;
    const getterStatus = Object.defineProperty({ ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE }, "certificate", {
        enumerable: true,
        get() {
            getterReads += 1;
            return certificate;
        }
    });
    const customPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_TLS_PROTOTYPE_CANARY" }),
        TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
    );
    const symbolStatus = { ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE };
    Object.assign(symbolStatus, { [Symbol("PRIVATE_TLS_SYMBOL_CANARY")]: true });
    for (const hostile of [
        getterStatus,
        new Proxy(TLS_RUNTIME_STATUS_FALLBACK_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_TLS_PROXY_CANARY");
            }
        }),
        customPrototype,
        symbolStatus,
        {
            ...TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
            certificate: new Date("2035-01-02T03:04:05.000Z")
        }
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.getTlsStatus().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.message, "The server returned an invalid response for admin-get-tls-status");
        assert.doesNotMatch(error.message, /PRIVATE_TLS_(?:PROXY|PROTOTYPE|SYMBOL)_CANARY/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects TLS accessors without evaluating them");

    const mutable = structuredClone(TLS_RUNTIME_STATUS_FALLBACK_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return mutable;
    });
    const snapshot = await client.getTlsStatus();
    mutable.certificate!.domain = "changed-after-validation.example.test";
    assertDetachedEqual(snapshot, TLS_RUNTIME_STATUS_FALLBACK_FIXTURE);
    assert.deepEqual(calls, [expectedCall(AdminDashboardOperations.getTlsStatus)]);
});

test("Let's Encrypt issuance input and result are canonical, exact, detached, and non-reflective", async () => {
    const canonicalInput = {
        email: "owner@example.test",
        domain: "bb.example.test",
        staging: true
    };
    assert.deepEqual(
        IssueLetsEncryptInputSchema.parse({
            email: "  owner@example.test  ",
            domain: "  bb.example.test  ",
            staging: true
        }),
        canonicalInput
    );
    assert.deepEqual(
        IssueLetsEncryptResultSchema.parse(ISSUE_LETSENCRYPT_SUCCESS_FIXTURE),
        ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
    );

    for (const input of [
        { ...canonicalInput, privateToken: "PRIVATE_TLS_ISSUE_INPUT_CANARY" },
        { ...canonicalInput, email: " " },
        { ...canonicalInput, email: "e".repeat(321) },
        { ...canonicalInput, domain: "d".repeat(254) },
        { ...canonicalInput, staging: "yes" }
    ]) {
        assert.equal(IssueLetsEncryptInputSchema.safeParse(input).success, false);
    }
    for (const result of [
        { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, privateKey: "PRIVATE_TLS_ISSUE_OUTPUT_CANARY" },
        { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, success: false },
        { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, certExpiry: null },
        { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, certExpiry: "not-an-iso-date" },
        { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, certExpiry: "+010000-01-02T03:04:05.000Z" },
        {
            ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE,
            status: { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE.status, boundPort: null }
        }
    ]) {
        assert.equal(IssueLetsEncryptResultSchema.safeParse(result).success, false);
        const client = createAdminContractClient(async () => result);
        const error = await client.issueLetsEncrypt(canonicalInput).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-issue-letsencrypt");
        assert.equal(error.message, "The server returned an invalid response for admin-issue-letsencrypt");
        assert.doesNotMatch(error.message, /PRIVATE_TLS_ISSUE_OUTPUT_CANARY|not-an-iso-date/);
    }

    let inputGetterReads = 0;
    const accessorInput = Object.defineProperty({ ...canonicalInput }, "domain", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return "bb.example.test";
        }
    });
    const customInputPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_TLS_ISSUE_INPUT_PROTOTYPE_CANARY" }),
        canonicalInput
    );
    const symbolInput = { ...canonicalInput };
    Object.assign(symbolInput, { [Symbol("PRIVATE_TLS_ISSUE_INPUT_SYMBOL_CANARY")]: true });
    for (const hostile of [
        accessorInput,
        new Proxy(canonicalInput, {
            ownKeys() {
                throw new Error("PRIVATE_TLS_ISSUE_INPUT_PROXY_CANARY");
            }
        }),
        customInputPrototype,
        symbolInput
    ]) {
        let calls = 0;
        const client = createAdminContractClient(async () => {
            calls += 1;
            return ISSUE_LETSENCRYPT_SUCCESS_FIXTURE;
        });
        const error = await client.issueLetsEncrypt(hostile).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-issue-letsencrypt input");
        assert.equal(calls, 0, "hostile input is rejected before transport");
        assert.doesNotMatch(error.message, /PRIVATE_TLS_ISSUE_INPUT_(?:PROXY|PROTOTYPE|SYMBOL)_CANARY/);
    }
    assert.equal(inputGetterReads, 0, "the browser boundary rejects input accessors without evaluating them");

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({ ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE }, "status", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return ISSUE_LETSENCRYPT_SUCCESS_FIXTURE.status;
        }
    });
    const customOutputPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_TLS_ISSUE_OUTPUT_PROTOTYPE_CANARY" }),
        ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
    );
    for (const hostile of [
        accessorOutput,
        new Proxy(ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_TLS_ISSUE_OUTPUT_PROXY_CANARY");
            }
        }),
        customOutputPrototype
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.issueLetsEncrypt(canonicalInput).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-issue-letsencrypt");
        assert.doesNotMatch(error.message, /PRIVATE_TLS_ISSUE_OUTPUT_(?:PROXY|PROTOTYPE)_CANARY/);
    }
    assert.equal(outputGetterReads, 0, "the browser boundary rejects output accessors without evaluating them");

    const mutableInput = { ...canonicalInput };
    const mutableResult = structuredClone(ISSUE_LETSENCRYPT_SUCCESS_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, body });
        return mutableResult;
    });
    const snapshot = await client.issueLetsEncrypt(mutableInput);
    mutableInput.domain = "changed-after-request.example.test";
    mutableResult.status.configuredPort = 9443;
    assertDetachedEqual(snapshot, ISSUE_LETSENCRYPT_SUCCESS_FIXTURE);
    assert.deepEqual(calls, [expectedCall(AdminDashboardOperations.issueLetsEncrypt, canonicalInput)]);
});

test("Find My key status is exact, relational, detached, and non-reflective", async () => {
    const accepted = [
        FIND_MY_KEYS_STATUS_FIXTURE,
        {
            LocalStorage: { present: false, valid: false },
            FMIP: { present: true, valid: true },
            FMF: { present: true, valid: false }
        }
    ];
    for (const value of accepted) assert.deepEqual(FindMyKeysStatusSchema.parse(value), value);

    const malformed = [
        { ...FIND_MY_KEYS_STATUS_FIXTURE, privatePath: "PRIVATE_FINDMY_PATH_CANARY" },
        { ...FIND_MY_KEYS_STATUS_FIXTURE, FMF: { present: false, valid: true } },
        { ...FIND_MY_KEYS_STATUS_FIXTURE, FMIP: { present: true, valid: false, bytes: 32 } },
        { ...FIND_MY_KEYS_STATUS_FIXTURE, LocalStorage: { present: "yes", valid: true } },
        { LocalStorage: FIND_MY_KEYS_STATUS_FIXTURE.LocalStorage, FMIP: FIND_MY_KEYS_STATUS_FIXTURE.FMIP }
    ];
    for (const value of malformed) {
        assert.equal(FindMyKeysStatusSchema.safeParse(value).success, false);
        const client = createAdminContractClient(async () => value);
        const error = await client.getFindMyKeyStatus().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-get-findmy-key-status");
        assert.equal(error.message, "The server returned an invalid response for admin-get-findmy-key-status");
        assert.doesNotMatch(error.message, /PRIVATE_FINDMY_PATH_CANARY/);
    }

    let getterReads = 0;
    const getterStatus = Object.defineProperty({ ...FIND_MY_KEYS_STATUS_FIXTURE }, "FMF", {
        enumerable: true,
        get() {
            getterReads += 1;
            return { present: false, valid: false };
        }
    });
    const customPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_FINDMY_PROTOTYPE_CANARY" }),
        FIND_MY_KEYS_STATUS_FIXTURE
    );
    const symbolStatus = { ...FIND_MY_KEYS_STATUS_FIXTURE };
    Object.assign(symbolStatus, { [Symbol("PRIVATE_FINDMY_SYMBOL_CANARY")]: true });
    const nonEnumerableStatus = { ...FIND_MY_KEYS_STATUS_FIXTURE };
    Object.defineProperty(nonEnumerableStatus, "privatePath", {
        enumerable: false,
        value: "PRIVATE_FINDMY_NONENUMERABLE_CANARY"
    });
    for (const hostile of [
        getterStatus,
        new Proxy(FIND_MY_KEYS_STATUS_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_FINDMY_PROXY_CANARY");
            }
        }),
        customPrototype,
        symbolStatus,
        nonEnumerableStatus
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.getFindMyKeyStatus().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.message, "The server returned an invalid response for admin-get-findmy-key-status");
        assert.doesNotMatch(error.message, /PRIVATE_FINDMY_(?:PROXY|PROTOTYPE|SYMBOL|NONENUMERABLE)_CANARY/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects Find My accessors without evaluating them");

    const mutable = structuredClone(FIND_MY_KEYS_STATUS_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return mutable;
    });
    const snapshot = await client.getFindMyKeyStatus();
    mutable.FMF.present = true;
    assertDetachedEqual(snapshot, FIND_MY_KEYS_STATUS_FIXTURE);
    assert.deepEqual(calls, [expectedCall(AdminDashboardOperations.getFindMyKeyStatus)]);
});

test("Find My key import is bounded, exact, detached, and non-reflective", async () => {
    const sourceDir = "/Users/example/findmy-key-extractor/keys";
    const acceptedInputs = [{ sourceDir }, { sourceDir: `/${"é".repeat(2_047)}` }];
    for (const input of acceptedInputs) {
        assert.deepEqual(ImportFindMyKeysInputSchema.parse(input), input);
    }

    for (const input of [
        { sourceDir: "" },
        { sourceDir: "relative/keys" },
        { sourceDir: "/tmp/keys\0private" },
        { sourceDir: `/${"é".repeat(2_048)}` },
        { sourceDir, privatePath: "PRIVATE_FINDMY_IMPORT_INPUT_CANARY" },
        { sourceDir: 42 }
    ]) {
        assert.equal(ImportFindMyKeysInputSchema.safeParse(input).success, false);
    }

    const malformedResults = [
        { ...FIND_MY_KEYS_IMPORT_FIXTURE, privatePath: "PRIVATE_FINDMY_IMPORT_RESULT_CANARY" },
        { ...FIND_MY_KEYS_IMPORT_FIXTURE, LocalStorage: "copied" },
        { ...FIND_MY_KEYS_IMPORT_FIXTURE, FMIP: null },
        { LocalStorage: "imported", FMIP: "invalid" }
    ];
    for (const result of malformedResults) {
        assert.equal(ImportFindMyKeysResultSchema.safeParse(result).success, false);
        const client = createAdminContractClient(async () => result);
        const error = await client.importFindMyKeys({ sourceDir }).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-import-findmy-keys");
        assert.equal(error.message, "The server returned an invalid response for admin-import-findmy-keys");
        assert.doesNotMatch(error.message, /PRIVATE_FINDMY_IMPORT_RESULT_CANARY|copied/);
    }

    let inputGetterReads = 0;
    const accessorInput = Object.defineProperty({}, "sourceDir", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return sourceDir;
        }
    });
    const inputCustomPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_FINDMY_IMPORT_PROTOTYPE_CANARY" }),
        { sourceDir }
    );
    const inputWithSymbol = { sourceDir };
    Object.assign(inputWithSymbol, { [Symbol("PRIVATE_FINDMY_IMPORT_SYMBOL_CANARY")]: true });
    let transportCalls = 0;
    const rejectingInputClient = createAdminContractClient(async () => {
        transportCalls += 1;
        return FIND_MY_KEYS_IMPORT_FIXTURE;
    });
    for (const hostile of [
        accessorInput,
        new Proxy(
            { sourceDir },
            {
                ownKeys() {
                    throw new Error("PRIVATE_FINDMY_IMPORT_PROXY_CANARY");
                }
            }
        ),
        inputCustomPrototype,
        inputWithSymbol,
        { sourceDir, privatePath: "PRIVATE_FINDMY_IMPORT_EXTRA_CANARY" }
    ]) {
        const error = await rejectingInputClient.importFindMyKeys(hostile as never).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-import-findmy-keys input");
        assert.doesNotMatch(error.message, /PRIVATE_FINDMY_IMPORT_(?:PROXY|PROTOTYPE|SYMBOL|EXTRA)_CANARY/);
    }
    assert.equal(inputGetterReads, 0, "the browser boundary rejects import accessors without evaluating them");
    assert.equal(transportCalls, 0, "invalid import inputs are rejected before transport");

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({ FMIP: "invalid", FMF: "missing" }, "LocalStorage", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return "imported";
        }
    });
    for (const hostile of [
        accessorOutput,
        new Proxy(FIND_MY_KEYS_IMPORT_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_FINDMY_IMPORT_OUTPUT_PROXY_CANARY");
            }
        }),
        Object.assign(
            Object.create({ privatePath: "PRIVATE_FINDMY_IMPORT_OUTPUT_PROTOTYPE_CANARY" }),
            FIND_MY_KEYS_IMPORT_FIXTURE
        )
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.importFindMyKeys({ sourceDir }).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-import-findmy-keys");
        assert.doesNotMatch(error.message, /PRIVATE_FINDMY_IMPORT_OUTPUT_(?:PROXY|PROTOTYPE)_CANARY/);
    }
    assert.equal(outputGetterReads, 0, "the browser boundary rejects result accessors without evaluating them");

    const mutableInput = { sourceDir };
    const mutableResult = structuredClone(FIND_MY_KEYS_IMPORT_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, body });
        return mutableResult;
    });
    const snapshot = await client.importFindMyKeys(mutableInput);
    mutableInput.sourceDir = "/changed/after/request";
    mutableResult.LocalStorage = "missing";
    assertDetachedEqual(snapshot, FIND_MY_KEYS_IMPORT_FIXTURE);
    assertPlainDataEqual(calls, [expectedCall(AdminDashboardOperations.importFindMyKeys, { sourceDir })]);
});

test("RCS cookie re-auth is exact, bounded, raw-preserving, detached, and non-reflective", async () => {
    const rawCookies = "  SID=PRIVATE_RCS_COOKIE_INPUT; HSID=raw  ";
    const expectedMaximum = 128 * 1024;
    assert.equal(RCS_REAUTH_COOKIES_MAX_LENGTH, expectedMaximum);
    const maximumCookies = "x".repeat(expectedMaximum);
    for (const input of [{ cookies: rawCookies }, { cookies: maximumCookies }]) {
        assert.deepEqual(RcsReauthCookiesInputSchema.parse(input), input, "cookie input is never trimmed");
    }
    for (const input of [
        { cookies: "" },
        { cookies: `${maximumCookies}x` },
        { cookies: rawCookies, privatePath: "PRIVATE_RCS_INPUT_EXTRA_CANARY" },
        { cookies: 42 }
    ]) {
        assert.equal(RcsReauthCookiesInputSchema.safeParse(input).success, false);
    }

    for (const result of [RCS_REAUTH_COOKIES_APPLIED_FIXTURE, RCS_REAUTH_COOKIES_STAGED_FIXTURE]) {
        assert.deepEqual(RcsReauthCookiesResultSchema.parse(result), result);
    }
    const malformedResults = [
        { ...RCS_REAUTH_COOKIES_APPLIED_FIXTURE, ok: false },
        { reauthed: true, ok: true },
        { ...RCS_REAUTH_COOKIES_APPLIED_FIXTURE, privateToken: "PRIVATE_RCS_RESULT_EXTRA_CANARY" },
        { ...RCS_REAUTH_COOKIES_STAGED_FIXTURE, staged: false },
        { ...RCS_REAUTH_COOKIES_STAGED_FIXTURE, connected: true },
        { ...RCS_REAUTH_COOKIES_STAGED_FIXTURE, message: "" },
        { ...RCS_REAUTH_COOKIES_STAGED_FIXTURE, message: "x".repeat(RCS_REAUTH_MESSAGE_MAX_LENGTH + 1) },
        { reauthed: false, connected: false, message: "missing staged confirmation" }
    ];
    for (const result of malformedResults) {
        assert.equal(RcsReauthCookiesResultSchema.safeParse(result).success, false);
        const client = createAdminContractClient(async () => result);
        const error = await client.reauthRcsCookies({ cookies: rawCookies }).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-reauth-cookies");
        assert.equal(error.message, "The server returned an invalid response for rcs-reauth-cookies");
        assert.doesNotMatch(error.message, /PRIVATE_RCS_(?:COOKIE_INPUT|RESULT_EXTRA)_CANARY/);
    }

    let inputGetterReads = 0;
    const accessorInput = Object.defineProperty({}, "cookies", {
        enumerable: true,
        get() {
            inputGetterReads += 1;
            return rawCookies;
        }
    });
    const inputWithSymbol = { cookies: rawCookies };
    Object.assign(inputWithSymbol, { [Symbol("PRIVATE_RCS_INPUT_SYMBOL_CANARY")]: true });
    const inputWithNonEnumerable = { cookies: rawCookies };
    Object.defineProperty(inputWithNonEnumerable, "privatePath", {
        enumerable: false,
        value: "PRIVATE_RCS_INPUT_NONENUMERABLE_CANARY"
    });
    let transportCalls = 0;
    const rejectingInputClient = createAdminContractClient(async () => {
        transportCalls += 1;
        return RCS_REAUTH_COOKIES_APPLIED_FIXTURE;
    });
    for (const hostile of [
        accessorInput,
        new Proxy(
            { cookies: rawCookies },
            {
                ownKeys() {
                    throw new Error("PRIVATE_RCS_INPUT_PROXY_CANARY");
                }
            }
        ),
        Object.assign(Object.create({ privatePath: "PRIVATE_RCS_INPUT_PROTOTYPE_CANARY" }), {
            cookies: rawCookies
        }),
        inputWithSymbol,
        inputWithNonEnumerable,
        { cookies: `${maximumCookies}x` },
        { cookies: rawCookies, privatePath: "PRIVATE_RCS_INPUT_EXTRA_CANARY" }
    ]) {
        const error = await rejectingInputClient.reauthRcsCookies(hostile as never).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-reauth-cookies input");
        assert.doesNotMatch(
            error.message,
            /PRIVATE_RCS_INPUT_(?:PROXY|PROTOTYPE|SYMBOL|NONENUMERABLE|EXTRA)_CANARY|PRIVATE_RCS_COOKIE_INPUT/
        );
    }
    assert.equal(inputGetterReads, 0, "the browser boundary rejects cookie accessors without evaluating them");
    assert.equal(transportCalls, 0, "invalid cookie inputs are rejected before transport");

    let outputGetterReads = 0;
    const accessorOutput = Object.defineProperty({ reauthed: true, connected: false }, "ok", {
        enumerable: true,
        get() {
            outputGetterReads += 1;
            return true;
        }
    });
    const outputWithSymbol = { ...RCS_REAUTH_COOKIES_APPLIED_FIXTURE };
    Object.assign(outputWithSymbol, { [Symbol("PRIVATE_RCS_OUTPUT_SYMBOL_CANARY")]: true });
    const outputWithNonEnumerable = { ...RCS_REAUTH_COOKIES_APPLIED_FIXTURE };
    Object.defineProperty(outputWithNonEnumerable, "privatePath", {
        enumerable: false,
        value: "PRIVATE_RCS_OUTPUT_NONENUMERABLE_CANARY"
    });
    for (const hostile of [
        accessorOutput,
        new Proxy(RCS_REAUTH_COOKIES_APPLIED_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_RCS_OUTPUT_PROXY_CANARY");
            }
        }),
        Object.assign(
            Object.create({ privatePath: "PRIVATE_RCS_OUTPUT_PROTOTYPE_CANARY" }),
            RCS_REAUTH_COOKIES_APPLIED_FIXTURE
        ),
        outputWithSymbol,
        outputWithNonEnumerable
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.reauthRcsCookies({ cookies: rawCookies }).catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "rcs-reauth-cookies");
        assert.doesNotMatch(
            error.message,
            /PRIVATE_RCS_OUTPUT_(?:PROXY|PROTOTYPE|SYMBOL|NONENUMERABLE)_CANARY|PRIVATE_RCS_COOKIE_INPUT/
        );
    }
    assert.equal(outputGetterReads, 0, "the browser boundary rejects result accessors without evaluating them");

    const mutableInput = { cookies: rawCookies };
    const mutableResult = structuredClone(RCS_REAUTH_COOKIES_APPLIED_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, body });
        return mutableResult;
    });
    const snapshot = await client.reauthRcsCookies(mutableInput);
    mutableInput.cookies = "PRIVATE_RCS_CHANGED_AFTER_REQUEST";
    mutableResult.connected = true;
    assertDetachedEqual(snapshot, RCS_REAUTH_COOKIES_APPLIED_FIXTURE);
    assertPlainDataEqual(calls, [expectedCall(AdminDashboardOperations.reauthRcsCookies, { cookies: rawCookies })]);
    assert.notEqual(calls[0]?.body, mutableInput, "the secret input crosses transport as a detached snapshot");
});

test("Zrok start result is exact, relational, detached, and non-reflective", async () => {
    const accepted = [
        START_ZROK_READY_FIXTURE,
        {
            running: false,
            url: null,
            available: true,
            readiness: "timed_out"
        },
        {
            running: true,
            url: "https://share.example.test/path",
            available: false,
            readiness: "error"
        },
        {
            running: false,
            url: null,
            available: false,
            readiness: "unavailable"
        }
    ] as const;
    for (const value of accepted) assert.deepEqual(ZrokStartResultSchema.parse(value), value);

    const malformed = [
        { ...START_ZROK_READY_FIXTURE, privateToken: "PRIVATE_ZROK_RESULT_CANARY" },
        { ...START_ZROK_READY_FIXTURE, url: "http://share.example.test" },
        { ...START_ZROK_READY_FIXTURE, url: "https://user:secret@share.example.test" },
        { ...START_ZROK_READY_FIXTURE, url: `https://${"x".repeat(2_049)}.test` },
        { ...START_ZROK_READY_FIXTURE, running: false },
        { ...START_ZROK_READY_FIXTURE, url: null },
        { running: true, url: null, available: true, readiness: "pending" },
        { running: false, url: null, available: true, readiness: "idle" },
        { running: true, url: null, available: true, readiness: "timed_out" },
        { running: false, url: "https://stale.example.test", available: true, readiness: "error" }
    ];
    for (const value of malformed) {
        assert.equal(ZrokStartResultSchema.safeParse(value).success, false);
        const client = createAdminContractClient(async () => value);
        const error = await client.startZrok().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-start-zrok");
        assert.equal(error.message, "The server returned an invalid response for admin-start-zrok");
        assert.doesNotMatch(error.message, /PRIVATE_ZROK_RESULT_CANARY|secret@/);
    }

    let getterReads = 0;
    const accessor = Object.defineProperty({ ...START_ZROK_READY_FIXTURE }, "url", {
        enumerable: true,
        get() {
            getterReads += 1;
            return "https://share.example.test";
        }
    });
    const customPrototype = Object.assign(
        Object.create({ privatePath: "PRIVATE_ZROK_PROTOTYPE_CANARY" }),
        START_ZROK_READY_FIXTURE
    );
    const symbolResult = { ...START_ZROK_READY_FIXTURE };
    Object.assign(symbolResult, { [Symbol("PRIVATE_ZROK_SYMBOL_CANARY")]: true });
    const nonEnumerableResult = { ...START_ZROK_READY_FIXTURE };
    Object.defineProperty(nonEnumerableResult, "privatePath", {
        enumerable: false,
        value: "PRIVATE_ZROK_NONENUMERABLE_CANARY"
    });
    for (const hostile of [
        accessor,
        new Proxy(START_ZROK_READY_FIXTURE, {
            ownKeys() {
                throw new Error("PRIVATE_ZROK_PROXY_CANARY");
            }
        }),
        customPrototype,
        symbolResult,
        nonEnumerableResult
    ]) {
        const client = createAdminContractClient(async () => hostile);
        const error = await client.startZrok().catch(reason => reason as Error);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.message, "The server returned an invalid response for admin-start-zrok");
        assert.doesNotMatch(error.message, /PRIVATE_ZROK_(?:PROXY|PROTOTYPE|SYMBOL|NONENUMERABLE)_CANARY/);
    }
    assert.equal(getterReads, 0, "the browser boundary rejects Zrok accessors without evaluating them");

    const mutable = structuredClone(START_ZROK_READY_FIXTURE);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = createAdminContractClient(async (method, path, body) => {
        calls.push({ method, path, ...(body === undefined ? {} : { body }) });
        return mutable;
    });
    const snapshot = await client.startZrok();
    mutable.url = "https://changed-after-validation.example.test";
    assertDetachedEqual(snapshot, START_ZROK_READY_FIXTURE);
    assert.deepEqual(calls, [expectedCall(AdminDashboardOperations.startZrok, {})]);
});

test("test-notification contract enforces truthful arithmetic and a detached secret-free result", async () => {
    for (const malformed of [
        { total: 3, sent: 1, failed: 1, configured: true },
        { total: 1, sent: 1, failed: 0, configured: false },
        { total: Number.MAX_SAFE_INTEGER + 1, sent: Number.MAX_SAFE_INTEGER + 1, failed: 0, configured: true },
        { ...SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE, providerError: "PRIVATE_PROVIDER_CANARY" }
    ]) {
        assert.equal(SendTestNotificationResultSchema.safeParse(malformed).success, false);
        const client = createAdminContractClient(async () => malformed);
        const error = await client.sendTestNotification().catch(reason => reason as unknown);
        assert.ok(error instanceof AdminContractViolationError);
        assert.equal(error.operation, "admin-send-test-notification");
        assert.equal(error.message, "The server returned an invalid response for admin-send-test-notification");
        assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_CANARY/);
    }

    let configuredDescriptorReads = 0;
    const changing = new Proxy(
        {
            total: 0,
            sent: 0,
            failed: 0,
            configured: false as boolean | string
        },
        {
            getOwnPropertyDescriptor(target, key) {
                const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
                if (key !== "configured" || !descriptor) return descriptor;
                configuredDescriptorReads += 1;
                return {
                    ...descriptor,
                    value: configuredDescriptorReads === 1 ? false : "PRIVATE_CHANGING_CANARY"
                };
            }
        }
    );
    const client = createAdminContractClient(async () => changing);
    assertDetachedEqual(await client.sendTestNotification(), SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE);
    assert.equal(configuredDescriptorReads, 1);
});

test("browser validation returns detached data that transport code cannot mutate afterward", async () => {
    const response = {
        devices: [{ ...DEVICE_SUMMARY_FIXTURE }]
    };
    const transparentProxy = new Proxy(response, {});
    const client = createAdminContractClient(async () => transparentProxy);

    const validated = await client.listDevices();
    response.devices[0]!.name = "changed after validation";

    assert.equal(validated.devices[0]?.name, DEVICE_SUMMARY_FIXTURE.name);
    assert.notEqual(validated, transparentProxy);
    assert.equal(Object.getPrototypeOf(validated), null);
    assert.equal(Object.getPrototypeOf(validated.devices[0]!), null);
});

test("browser validation checks the detached snapshot rather than rereading transport getters", async () => {
    let descriptorReads = 0;
    const response = new Proxy(
        { devices: [{ ...DEVICE_SUMMARY_FIXTURE }] as unknown },
        {
            getOwnPropertyDescriptor(target, key) {
                const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
                if (key !== "devices" || !descriptor) return descriptor;
                descriptorReads += 1;
                return {
                    ...descriptor,
                    value: descriptorReads === 1 ? [{ ...DEVICE_SUMMARY_FIXTURE }] : "invalid-after-validation"
                };
            }
        }
    );
    const client = createAdminContractClient(async () => response);

    assertDetachedEqual(await client.listDevices(), LIST_DEVICES_SUCCESS_FIXTURE);
    assert.equal(descriptorReads, 1);
});

test("browser array guards reject sparse slots and properties the Zod schemas would strip", async () => {
    const sparseDevices = new Array(1);
    const sparseClient = createAdminContractClient(async () => ({ devices: sparseDevices }));
    await assert.rejects(() => sparseClient.listDevices(), AdminContractViolationError);

    const devicesWithExtraField = [{ ...DEVICE_SUMMARY_FIXTURE }];
    Object.assign(devicesWithExtraField, { privateField: "must-not-cross-wire" });
    const extraFieldClient = createAdminContractClient(async () => ({ devices: devicesWithExtraField }));
    await assert.rejects(() => extraFieldClient.listDevices(), AdminContractViolationError);

    const sparseAddresses = new Array(1) as string[];
    await assert.rejects(
        () => extraFieldClient.queryContacts({ addresses: sparseAddresses }),
        (error: unknown) => error instanceof AdminContractViolationError && error.operation === "query-contacts input"
    );
});

test("browser client rejects strict-shape drift, malformed nested values, and invalid query input", async () => {
    const responses: unknown[] = [
        { devices: [{ ...DEVICE_SUMMARY_FIXTURE, token: "private-field" }] },
        { removed: -1 },
        { contacts: [{ ...CONTACTS_SUCCESS_FIXTURE.contacts[0], avatarEtag: "not-an-etag" }] },
        { status: "Authorized" },
        { alerts: [{ ...ADMIN_ALERT_FIXTURE, created: "not-milliseconds" }] },
        { removed: -1 },
        { updated: 1, unexpected: true },
        { ...CLEAR_LOGS_SUCCESS_FIXTURE, complete: "yes" }
    ];
    const client = createAdminContractClient(async () => responses.shift());

    await assert.rejects(() => client.listDevices(), AdminContractViolationError);
    await assert.rejects(() => client.purgeDevices(), AdminContractViolationError);
    await assert.rejects(() => client.listContacts(), AdminContractViolationError);
    await assert.rejects(() => client.contactPermissionStatus(), AdminContractViolationError);
    await assert.rejects(() => client.listAlerts(), AdminContractViolationError);
    await assert.rejects(() => client.clearAlerts(), AdminContractViolationError);
    await assert.rejects(() => client.markAlertsAsRead({ ids: [ADMIN_ALERT_FIXTURE.id] }), AdminContractViolationError);
    await assert.rejects(() => client.clearLogs(), AdminContractViolationError);
    await assert.rejects(
        () => client.queryContacts({ addresses: [] } as QueryContactsInput),
        (error: unknown) => error instanceof AdminContractViolationError && error.operation === "query-contacts input"
    );
    await assert.rejects(
        () => client.markAlertsAsRead({ ids: [""] }),
        (error: unknown) =>
            error instanceof AdminContractViolationError && error.operation === "mark-alerts-as-read input"
    );
});

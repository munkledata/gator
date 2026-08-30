import type { ResponseFormat } from "@bluebubbles/protocol";
import { z } from "zod";
import {
    ActivateLanResultSchema,
    AdminAlertSchema,
    AttachmentCacheClearResultSchema,
    AttachmentCacheInfoSchema,
    AdminCapabilityMatrixResultSchema,
    AutoStartRuntimeStatusSchema,
    ClearAlertsResultSchema,
    ClearLogsResultSchema,
    CloudflareDdnsSyncResultSchema,
    type ConfigPatch,
    ContactPermissionResultSchema,
    ContactsResultSchema,
    type CreateScheduledMessageInput,
    CreateScheduledMessageInputSchema,
    CreateWebhookInputSchema,
    DeviceSummarySchema,
    DeleteAllScheduledMessagesResultSchema,
    DeleteScheduledMessageInputSchema,
    DeleteScheduledMessageResultSchema,
    DeleteWebhookResultSchema,
    EnvironmentInfoSchema,
    FcmStatusSchema,
    FirebaseSetupStateSchema,
    FcmMutationResultSchema,
    FindMyKeysStatusSchema,
    ImportFindMyKeysResultSchema,
    IssueLetsEncryptResultSchema,
    KeepAwakeRuntimeStatusSchema,
    GenerateVapidKeysResultSchema,
    ListDevicesResultSchema,
    ListAlertsResultSchema,
    ListScheduledMessagesResultSchema,
    ListWebhooksResultSchema,
    MarkAlertsReadResultSchema,
    MessageBackupRunSchema,
    MessageBackupStatusResultSchema,
    PermissionsResultSchema,
    PrivateApiRequirementsResultSchema,
    PrivateApiStatusSchema,
    RcsPairStartResultSchema,
    RcsPairStatusResultSchema,
    RcsUnpairResultSchema,
    RcsStatusResultSchema,
    RcsReauthCookiesResultSchema,
    ReinjectHelperResultSchema,
    RuntimeIdentityResultSchema,
    PublicIpResultSchema,
    PurgeDevicesResultSchema,
    QueryChatsInputSchema,
    SendTestNotificationResultSchema,
    SetFcmOAuthClientResultSchema,
    SetFcmServiceAccountResultSchema,
    RunMessageBackupNowResultSchema,
    ScheduledMessageResultSchema,
    SanitizedConfigResultSchema,
    SchedulingChatsResultSchema,
    StartFirebaseSetupResultSchema,
    StatisticsSnapshotResultSchema,
    TestMessageBackupConnectionResultSchema,
    ZrokStartResultSchema,
    TlsRuntimeStatusSchema,
    UpdateScheduledMessageInputSchema,
    UpdateConfigInputSchema,
    UpdateWebhookInputSchema,
    WebhookResultSchema,
    WebPushStatusSchema,
    WebPushMutationResultSchema
} from "./contracts";
import {
    ADMIN_CAPABILITY_DEFINITIONS,
    liveValidationForCapabilityStatus,
    staticUnavailableReasonForCapability,
    type AdminCapabilityEntry
} from "./capabilities";

function canonicalFixture<Schema extends z.ZodTypeAny>(
    schema: Schema,
    candidate: z.input<Schema>
): z.output<Schema> {
    return schema.parse(candidate);
}

export const SANITIZED_CONFIG_FIXTURE = canonicalFixture(SanitizedConfigResultSchema, {
    configSchemaVersion: 1,
    setupState: "required",
    socketPort: 1234,
    serverAddress: "",
    autoCaffeinate: false,
    autoStart: false,
    autoStartMethod: "unset",
    enablePrivateApi: false,
    enableFtPrivateApi: false,
    encryptComs: false,
    tunnelProvider: "none",
    cloudflareDdnsEnabled: false,
    cloudflareDdnsRecord: "",
    cloudflareDdnsZone: "",
    cloudflareDdnsProxied: false,
    cloudflareDdnsIntervalSeconds: 300,
    tlsEnabled: false,
    tlsPort: 1235,
    tlsMode: "self-signed",
    tlsCertPath: "",
    tlsKeyPath: "",
    tlsDomain: "",
    acmeEmail: "",
    acmeStaging: false,
    rcsEnabled: false,
    rcsPingMinutes: 20,
    rcsReconcileEnabled: false,
    rcsDiscoveryMinutes: 5,
    openFindmyOnStartup: false,
    messageBackupEnabled: false,
    messageBackupDestinationType: "folder",
    messageBackupFolderPath: "",
    messageBackupSmbUrl: "",
    messageBackupSmbUsername: "",
    messageBackupInterval: "daily",
    messageBackupRetainSnapshots: 7,
    persistLogs: false,
    errorLogIngestionEnabled: false,
    tutorialIsDone: false,
    tutorial_is_done: false,
    notifications: {
        defaultProvider: "fcm",
        fcm: { enabled: true },
        webpush: { enabled: false }
    }
});

export const UPDATE_CONFIG_INPUT_FIXTURE = canonicalFixture(
    UpdateConfigInputSchema,
    {
        socketPort: 4321,
        autoStartMethod: "login-item"
    } satisfies ConfigPatch
);

export const ENVIRONMENT_INFO_FIXTURE = canonicalFixture(EnvironmentInfoSchema, {
    version: "2.0.15",
    platform: "darwin",
    node: "24.4.1",
    findmyNeedsKeys: true,
    isMinMonterey: true
});

export const ADMIN_CAPABILITY_MATRIX_FIXTURE = canonicalFixture(
    AdminCapabilityMatrixResultSchema,
    {
        schemaVersion: 1,
        runtime: {
            platform: "darwin",
            architecture: "arm64",
            deploymentMode: "packaged",
            primaryListener: "loopback",
            localAdminAvailable: true
        },
        capabilities: ADMIN_CAPABILITY_DEFINITIONS.map(definition => {
            const unavailableReason = staticUnavailableReasonForCapability(definition, {
                platform: "darwin",
                architecture: "arm64",
                deploymentMode: "packaged"
            });
            const shared = {
                ...definition,
                transports: [...definition.transports],
                listeners: [...definition.listeners],
                architectures: [...definition.architectures],
                modes: [...definition.modes],
                liveValidation: liveValidationForCapabilityStatus(definition.status)
            };
            if (unavailableReason === null) {
                return {
                    ...shared,
                    availability: "available",
                    unavailableReason: null
                } satisfies AdminCapabilityEntry;
            }
            return {
                ...shared,
                availability: "unavailable",
                unavailableReason
            } satisfies AdminCapabilityEntry;
        })
    }
);

export const RUNTIME_IDENTITY_DETECTED_FIXTURE = canonicalFixture(RuntimeIdentityResultSchema, {
    computerId: "bluebubbles-mac.local",
    imessageAccount: {
        status: "detected",
        address: "person@example.test"
    }
});

export const AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE = canonicalFixture(
    AutoStartRuntimeStatusSchema,
    { configuredMethod: "unset", state: "disabled_next_login" }
);

export const KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE = canonicalFixture(
    KeepAwakeRuntimeStatusSchema,
    { configuredEnabled: false, state: "disabled" }
);

export const KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE = canonicalFixture(
    KeepAwakeRuntimeStatusSchema,
    { configuredEnabled: true, state: "running" }
);

export const FCM_STATUS_CONFIGURED_FIXTURE = canonicalFixture(FcmStatusSchema, {
    configured: true,
    projectId: "project-id",
    clientEmail: "firebase@example.test",
    oauthClientConfigured: true
});

export const FCM_STATUS_DISABLED_RETAINED_FIXTURE = canonicalFixture(FcmStatusSchema, {
    configured: false,
    projectId: "project-id",
    clientEmail: "firebase@example.test",
    oauthClientConfigured: false
});

export const WEBPUSH_STATUS_CONFIGURED_FIXTURE = canonicalFixture(WebPushStatusSchema, {
    publicKey: "public-vapid-key",
    enabled: true,
    configured: true,
    subject: "mailto:push@example.test"
});

export const WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE = canonicalFixture(WebPushStatusSchema, {
    publicKey: "public-vapid-key",
    enabled: false,
    configured: true,
    subject: "mailto:push@example.test"
});

export const WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE = canonicalFixture(WebPushStatusSchema, {
    publicKey: "public-vapid-key",
    enabled: true,
    configured: false,
    subject: "mailto:push@example.test"
});

export const ATTACHMENT_CACHE_INFO_FIXTURE = canonicalFixture(AttachmentCacheInfoSchema, {
    count: 2,
    size: 18
});

export const ATTACHMENT_CACHE_CLEAR_FIXTURE = canonicalFixture(AttachmentCacheClearResultSchema, {
    removed: 2,
    bytesFreed: 18,
    remaining: { count: 0, size: 0 }
});

export const STATISTICS_SNAPSHOT_FIXTURE = canonicalFixture(StatisticsSnapshotResultSchema, {
    range: "30-days",
    after: 1_786_000_000_000,
    messageCount: 1_200,
    imageCount: 23,
    videoCount: 7,
    topGroup: "Family Chat",
    bestFriend: "Ada"
});

export const DEVICE_SUMMARY_FIXTURE = canonicalFixture(DeviceSummarySchema, {
    id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
    name: "Example phone",
    provider: "fcm",
    createdAt: 1_800_000_000_000,
    lastActiveAt: 1_800_000_100_000
});

export const LIST_DEVICES_SUCCESS_FIXTURE = canonicalFixture(ListDevicesResultSchema, {
    devices: [DEVICE_SUMMARY_FIXTURE]
});

export const SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE = canonicalFixture(SendTestNotificationResultSchema, {
    total: 3,
    sent: 2,
    failed: 1,
    configured: true
});

export const SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE = canonicalFixture(SendTestNotificationResultSchema, {
    total: 0,
    sent: 0,
    failed: 0,
    configured: false
});

export const PURGE_DEVICES_SUCCESS_FIXTURE = canonicalFixture(PurgeDevicesResultSchema, {
    removed: 3
});

export const GENERATE_VAPID_KEYS_SUCCESS_FIXTURE = canonicalFixture(GenerateVapidKeysResultSchema, {
    success: true,
    publicKey: "BBD_ADMIN_CONTRACT_PUBLIC_VAPID_KEY"
});

export const WEBPUSH_MUTATION_SUCCESS_FIXTURE = canonicalFixture(WebPushMutationResultSchema, {
    success: true
});

export const SET_FCM_SERVICE_ACCOUNT_SUCCESS_FIXTURE = canonicalFixture(
    SetFcmServiceAccountResultSchema,
    {
        success: true,
        projectId: "example-firebase-project",
        clientEmail: "firebase-adminsdk@example-firebase-project.iam.gserviceaccount.com"
    }
);

export const FCM_MUTATION_SUCCESS_FIXTURE = canonicalFixture(FcmMutationResultSchema, {
    success: true
});

export const SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE = canonicalFixture(
    SetFcmOAuthClientResultSchema,
    { success: true, configured: true }
);

export const START_FIREBASE_SETUP_SUCCESS_FIXTURE = canonicalFixture(
    StartFirebaseSetupResultSchema,
    {
        success: true,
        url:
            "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=example-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Foauth%2Fcallback&scope=example-scope&state=example-state&code_challenge=example-challenge&code_challenge_method=S256&access_type=offline&prompt=consent"
    }
);

export const FIREBASE_SETUP_IDLE_FIXTURE = canonicalFixture(FirebaseSetupStateSchema, {
    status: "idle"
});

export const PUBLIC_IP_SUCCESS_FIXTURE = canonicalFixture(PublicIpResultSchema, {
    ip: "8.8.4.4"
});

export const PUBLIC_IP_UNAVAILABLE_FIXTURE = canonicalFixture(PublicIpResultSchema, {
    ip: null
});

export const CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE = canonicalFixture(
    CloudflareDdnsSyncResultSchema,
    {
        ok: true,
        changed: true,
        ip: "8.8.4.4",
        previous: "1.1.1.1",
        record: "bb.example.com",
        message: "bb.example.com -> 8.8.4.4 (was 1.1.1.1)"
    }
);

export const ACTIVATE_LAN_SUCCESS_FIXTURE = canonicalFixture(ActivateLanResultSchema, {
    success: true,
    serverAddress: "http://192.168.50.12:1234",
    proxyService: "lan-url",
    tunnelProvider: "none",
    restartRequired: true
});

export const START_ZROK_READY_FIXTURE = canonicalFixture(ZrokStartResultSchema, {
    running: true,
    url: "https://share.example.test",
    available: true,
    readiness: "ready"
});

export const CONTACTS_SUCCESS_FIXTURE = canonicalFixture(ContactsResultSchema, {
    contacts: [
        {
            id: "contact-1",
            displayName: "Example Person",
            firstName: "Example",
            lastName: "Person",
            phoneNumbers: ["+15551234567"],
            emails: ["person@example.test"],
            hasAvatar: false,
            avatarEtag: null
        }
    ]
});

export const CONTACT_PERMISSION_SUCCESS_FIXTURE = canonicalFixture(ContactPermissionResultSchema, {
    status: "authorized"
});

export const PERMISSIONS_SUCCESS_FIXTURE = canonicalFixture(PermissionsResultSchema, [
    { name: "Full Disk Access", pass: true },
    { name: "Accessibility", pass: false },
    { name: "Contacts", pass: true }
]);

export const PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE = canonicalFixture(
    PrivateApiRequirementsResultSchema,
    [
        {
            name: "Trusted helper available",
            pass: false,
            solution:
                "Private API helpers are retired in this build because no source-complete payload is approved. Use the supported fallbacks."
        },
        {
            name: "Private API enabled with trusted helper",
            pass: false,
            solution:
                "The retired helper cannot be enabled; an older saved toggle has no injection target and may be turned off."
        },
        {
            name: "Helper connected to Messages",
            pass: false,
            solution: "This build cannot connect because Private API helper injection is retired."
        }
    ]
);

export const PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE = canonicalFixture(PrivateApiStatusSchema, {
    available: false,
    connected: false,
    enabled: false,
    unavailable_reason: "trusted_helper_unavailable",
    ft_available: false,
    ft_connected: false,
    ft_enabled: false,
    ft_unavailable_reason: "trusted_helper_unavailable"
});

export const REINJECT_HELPER_SUCCESS_FIXTURE = canonicalFixture(ReinjectHelperResultSchema, {
    success: true,
    injected: ["Messages"],
    skipped: ["FaceTime"],
    unavailable_reason: null
});

export const REINJECT_HELPER_UNAVAILABLE_FIXTURE = canonicalFixture(ReinjectHelperResultSchema, {
    success: false,
    injected: [],
    skipped: [],
    unavailable_reason: "trusted_helper_unavailable"
});

export const TLS_RUNTIME_STATUS_FALLBACK_FIXTURE = canonicalFixture(TlsRuntimeStatusSchema, {
    configuredEnabled: true,
    configuredPort: 1235,
    configuredMode: "letsencrypt",
    configuredCertificateSource: "letsencrypt",
    serving: true,
    boundPort: 1235,
    effectiveCertificateSource: "self-signed",
    certificate: {
        domain: "bb.example.test",
        certExpiry: "2035-01-02T03:04:05.000Z",
        issuer: "Gator self-signed certificate",
        subjectAltName: "DNS:bb.example.test"
    },
    fallback: true,
    degraded: true,
    restartRequired: true
});

export const TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE = canonicalFixture(TlsRuntimeStatusSchema, {
    configuredEnabled: true,
    configuredPort: 1235,
    configuredMode: "self-signed",
    configuredCertificateSource: "self-signed",
    serving: true,
    boundPort: 1235,
    effectiveCertificateSource: "self-signed",
    certificate: {
        domain: "Gator",
        certExpiry: "2035-01-02T03:04:05.000Z",
        issuer: "Gator self-signed certificate",
        subjectAltName: null
    },
    fallback: true,
    degraded: true,
    restartRequired: false
});

export const ISSUE_LETSENCRYPT_SUCCESS_FIXTURE = canonicalFixture(IssueLetsEncryptResultSchema, {
    success: true,
    certExpiry: "2036-08-02T11:57:59.000Z",
    status: TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
});

export const FIND_MY_KEYS_STATUS_FIXTURE = canonicalFixture(FindMyKeysStatusSchema, {
    LocalStorage: { present: true, valid: true },
    FMIP: { present: true, valid: false },
    FMF: { present: false, valid: false }
});

export const FIND_MY_KEYS_IMPORT_FIXTURE = canonicalFixture(ImportFindMyKeysResultSchema, {
    LocalStorage: "imported",
    FMIP: "invalid",
    FMF: "missing"
});

export const RCS_STATUS_UNAVAILABLE_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: false,
    enabled: true,
    running: false,
    paired: false,
    connected: false,
    state: "unavailable"
});

export const RCS_STATUS_DISABLED_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: true,
    enabled: false,
    running: false,
    paired: false,
    connected: false,
    state: "disabled"
});

export const RCS_STATUS_STARTING_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: true,
    enabled: true,
    running: false,
    paired: false,
    connected: false,
    state: "starting"
});

export const RCS_STATUS_LAUNCH_FAILED_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: true,
    enabled: true,
    running: false,
    paired: false,
    connected: false,
    state: "failed",
    error: "The RCS bridge could not remain running."
});

export const RCS_STATUS_RUNNING_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: true,
    enabled: true,
    running: true,
    paired: true,
    connected: true,
    state: "paired",
    phoneID: "pixel-9",
    lastPhoneResponse: "2026-08-05T12:34:56Z",
    phoneResponding: true,
    browserActive: true
});

export const RCS_STATUS_UNREACHABLE_FIXTURE = canonicalFixture(RcsStatusResultSchema, {
    available: true,
    enabled: true,
    running: true,
    paired: false,
    connected: false,
    state: "unreachable",
    error: "The RCS bridge is temporarily unavailable."
});

export const RCS_PAIR_STATUS_DISABLED_FIXTURE = canonicalFixture(RcsPairStatusResultSchema, {
    state: "disabled"
});

export const RCS_PAIR_STATUS_AWAITING_EMOJI_FIXTURE = canonicalFixture(RcsPairStatusResultSchema, {
    state: "awaiting_emoji",
    emoji: "🍕"
});

export const RCS_PAIR_STATUS_FAILED_FIXTURE = canonicalFixture(RcsPairStatusResultSchema, {
    state: "failed",
    error: "RCS pairing could not complete. Verify the copied Google session and try again."
});

export const RCS_PAIR_STATUS_UNREACHABLE_FIXTURE = canonicalFixture(RcsPairStatusResultSchema, {
    state: "unreachable",
    error: "The RCS bridge is temporarily unavailable."
});

export const RCS_PAIR_START_FIXTURE = canonicalFixture(RcsPairStartResultSchema, {
    started: true,
    state: "pairing"
});

export const RCS_UNPAIR_SUCCESS_FIXTURE = canonicalFixture(RcsUnpairResultSchema, {
    unpaired: true,
    quiesced: true,
    resumed: true,
    localDataCleared: true,
    databaseCleared: true,
    mediaCleared: true
});

export const MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE = canonicalFixture(MessageBackupRunSchema, {
    id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
    trigger: "manual",
    status: "success",
    startedAt: 1_800_000_000_000,
    finishedAt: 1_800_000_001_000,
    chatsExported: 3,
    attachmentsCopied: 12,
    bytesCopied: 1_024,
    snapshotName: "chat-2027-01-15T08-00-00.db"
});

export const MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE = canonicalFixture(
    RunMessageBackupNowResultSchema,
    {
        started: true,
        alreadyRunning: false,
        runId: MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE.id
    }
);

export const MESSAGE_BACKUP_STATUS_FIXTURE = canonicalFixture(MessageBackupStatusResultSchema, {
    running: false,
    testing: false,
    runId: null,
    nextDueAt: 1_800_086_400_000,
    runs: [MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE]
});

export const MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE = canonicalFixture(
    TestMessageBackupConnectionResultSchema,
    { ok: true, root: "/Volumes/ExampleBackup" }
);

export const WEBHOOK_FIXTURE = canonicalFixture(WebhookResultSchema, {
    id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
    url: "https://hooks.example.com/bluebubbles",
    events: ["new-message"],
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
    secretConfigured: true
});

export const CREATE_WEBHOOK_INPUT_FIXTURE = canonicalFixture(CreateWebhookInputSchema, {
    url: WEBHOOK_FIXTURE.url,
    events: [...WEBHOOK_FIXTURE.events],
    secret: "replace-with-a-random-secret"
});

export const LIST_WEBHOOKS_SUCCESS_FIXTURE = canonicalFixture(ListWebhooksResultSchema, {
    webhooks: [WEBHOOK_FIXTURE]
});

export const UPDATE_WEBHOOK_INPUT_FIXTURE = canonicalFixture(UpdateWebhookInputSchema, {
    id: WEBHOOK_FIXTURE.id,
    events: ["new-message", "updated-message"]
});

export const UPDATED_WEBHOOK_FIXTURE = canonicalFixture(WebhookResultSchema, {
    ...WEBHOOK_FIXTURE,
    events: [...(UPDATE_WEBHOOK_INPUT_FIXTURE.events ?? [])]
});

export const DELETE_WEBHOOK_SUCCESS_FIXTURE = canonicalFixture(DeleteWebhookResultSchema, {
    removed: true
});

export const QUERY_CHATS_INPUT_FIXTURE = canonicalFixture(QueryChatsInputSchema, {
    with: ["participants"]
});

export const QUERY_CHATS_RESULT_FIXTURE = canonicalFixture(SchedulingChatsResultSchema, {
    chats: [
        {
            guid: "iMessage;+;chat123",
            chatIdentifier: "chat123",
            displayName: null,
            style: 43,
            isArchived: false,
            groupId: "group123",
            participants: [
                {
                    address: "+15550001111",
                    country: "US",
                    uncanonicalizedId: null,
                    service: "iMessage"
                }
            ]
        }
    ]
});

export const SCHEDULED_MESSAGE_FIXTURE = canonicalFixture(ScheduledMessageResultSchema, {
    id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
    chatGuid: "iMessage;-;+15551234567",
    text: "See you tomorrow",
    scheduledFor: 1_800_000_000_000,
    status: "pending",
    schedule: { type: "once" },
    method: "apple-script"
});

export const CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE = canonicalFixture(
    CreateScheduledMessageInputSchema,
    {
        chatGuid: SCHEDULED_MESSAGE_FIXTURE.chatGuid,
        text: SCHEDULED_MESSAGE_FIXTURE.text,
        scheduledFor: SCHEDULED_MESSAGE_FIXTURE.scheduledFor,
        schedule: { type: "once" },
        method: "apple-script"
    }
) as CreateScheduledMessageInput;

export const UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE = canonicalFixture(
    UpdateScheduledMessageInputSchema,
    {
        id: SCHEDULED_MESSAGE_FIXTURE.id,
        text: "Updated reminder"
    }
);

export const UPDATED_SCHEDULED_MESSAGE_FIXTURE = canonicalFixture(ScheduledMessageResultSchema, {
    ...SCHEDULED_MESSAGE_FIXTURE,
    text: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.text ?? SCHEDULED_MESSAGE_FIXTURE.text
});

export const LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE = canonicalFixture(
    ListScheduledMessagesResultSchema,
    { scheduledMessages: [SCHEDULED_MESSAGE_FIXTURE] }
);

export const DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE = canonicalFixture(
    DeleteScheduledMessageInputSchema,
    { id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e" }
);

export const DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE = canonicalFixture(
    DeleteScheduledMessageResultSchema,
    { removed: true }
);

export const DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE = canonicalFixture(
    DeleteAllScheduledMessagesResultSchema,
    { removed: 2 }
);

export const RCS_REAUTH_COOKIES_APPLIED_FIXTURE = canonicalFixture(RcsReauthCookiesResultSchema, {
    reauthed: true,
    ok: true,
    connected: false
});

export const RCS_REAUTH_COOKIES_STAGED_FIXTURE = canonicalFixture(RcsReauthCookiesResultSchema, {
    reauthed: false,
    staged: true,
    connected: false,
    message: "The RCS sidecar is restarting; cookies were staged for retry."
});

export const ADMIN_ALERT_FIXTURE = canonicalFixture(AdminAlertSchema, {
    id: "alert-1",
    type: "warn",
    value: "Example recoverable server warning",
    created: 1_800_000_200_000,
    isRead: false
});

export const LIST_ALERTS_SUCCESS_FIXTURE = canonicalFixture(ListAlertsResultSchema, {
    alerts: [ADMIN_ALERT_FIXTURE]
});

export const CLEAR_ALERTS_SUCCESS_FIXTURE = canonicalFixture(ClearAlertsResultSchema, {
    removed: 1
});

export const MARK_ALERTS_READ_SUCCESS_FIXTURE = canonicalFixture(MarkAlertsReadResultSchema, {
    updated: 1
});

export const CLEAR_LOGS_SUCCESS_FIXTURE = canonicalFixture(ClearLogsResultSchema, {
    memoryEntriesRemoved: 12,
    diskFilesRemoved: 3,
    diskBytesRemoved: 4096,
    memoryCleared: true,
    diskCleared: true,
    complete: true
});

export const CLEAR_LOGS_PARTIAL_FIXTURE = canonicalFixture(ClearLogsResultSchema, {
    memoryEntriesRemoved: 12,
    diskFilesRemoved: 2,
    diskBytesRemoved: 2048,
    memoryCleared: true,
    diskCleared: false,
    complete: false
});

const ErrorStatusSchema = z.union([
    z.literal(400),
    z.literal(401),
    z.literal(403),
    z.literal(404),
    z.literal(409),
    z.literal(413),
    z.literal(500),
    z.literal(503)
]);

/** Runtime form of the frozen envelope's reviewed error subset; no v1 bytes are changed here. */
export const AdminContractErrorFixtureSchema = z
    .object({
        status: ErrorStatusSchema,
        message: z.string().min(1),
        error: z
            .object({
                type: z.string().min(1).max(64).optional(),
                message: z.string().min(1),
                retryable: z.boolean().optional(),
                requestId: z.string().min(1).optional()
            })
            .strict()
    })
    .strict();

export const ADMIN_CONTRACT_ERROR_FIXTURE = canonicalFixture(AdminContractErrorFixtureSchema, {
    status: 500,
    message: "Server Error",
    error: {
        type: "internal_error",
        message: "Unexpected server error; reference request contract-fixture",
        retryable: false,
        requestId: "contract-fixture"
    }
});

// Compile-time proof that the evolving dashboard fixture remains a valid frozen v1 envelope.
const errorEnvelopeCompatibility: ResponseFormat<never> = ADMIN_CONTRACT_ERROR_FIXTURE;
void errorEnvelopeCompatibility;

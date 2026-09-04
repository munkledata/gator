import { z } from "zod";
import { randomUUID } from "node:crypto";
import { FCM_PUSH_ENCRYPTION_TYPE, type ServerInfoV1 } from "@bluebubbles/protocol";
import {
    AdminDashboardOperations,
    ADMIN_CAPABILITY_MATRIX_FIXTURE,
    AdminCapabilityMatrixResultSchema,
    ConfigSnapshotResultSchema,
    DEVICE_SUMMARY_FIXTURE,
    ENVIRONMENT_INFO_FIXTURE,
    FCM_STATUS_CONFIGURED_FIXTURE,
    LIST_DEVICES_SUCCESS_FIXTURE,
    PURGE_DEVICES_SUCCESS_FIXTURE,
    SanitizedConfigResultSchema,
    SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
    WEBPUSH_STATUS_CONFIGURED_FIXTURE
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { ConfigStore } from "../../data/config-db/ConfigStore";
import { toDeviceSummary, type Device } from "../../notifications/types";
import { DEFAULT_CONFIG } from "../../config/configSchema";
import type { ConfigService } from "../../config/ConfigService";
import { sanitizeConfig } from "../../config/sanitize";
import { isPublicHttpsUrl } from "../../networking/webhook";
import { detectMacOSVersion, macOSVersionString } from "../../host-platform/capabilities";
import { isValidWebPushAuth, isValidWebPushP256dh } from "../../notifications/webpush/encrypt";
import { parseServiceAccount } from "../../notifications/fcm/serviceAccount";
import {
    FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH,
    isCanonicalFcmPushEncryptionKey
} from "../../notifications/fcm/fcmPayloadCrypto";
import { isMinSonoma14_4 } from "../../findmy/macosVersion";
import { buildAdminCapabilityMatrix } from "../capabilityMatrix";
import { LEGACY_QUERY_AUTH_REMOVAL_DATE } from "../authCompatibility";

/** Permissive "no meaningful input" schema. */
const NoInput = z.object({}).passthrough();

const PingResultSchema = z.object({ pong: z.literal(true) }).strict();
const ServerInfoResultSchema = z
    .object({
        version: z.string(),
        server_version: z.string(),
        os_version: z.string(),
        private_api: z.boolean(),
        proxy_service: z.string().nullable(),
        supports_header_auth: z.boolean(),
        supports_socket_auth: z.boolean(),
        supports_download_grants: z.boolean(),
        supports_fcm_device_encryption: z.boolean(),
        supports_scoped_device_credentials: z.boolean(),
        legacy_query_auth: z.boolean(),
        legacy_query_auth_deprecated: z.boolean(),
        legacy_query_auth_removal_date: z.literal(LEGACY_QUERY_AUTH_REMOVAL_DATE),
        supports_message_deleted: z.boolean(),
        supports_message_search: z.boolean(),
        supports_send_contact: z.boolean(),
        supports_icloud_account: z.boolean(),
        rcs: z.boolean(),
        supports_error_log_upload: z.boolean()
    })
    .strict();
const RegisterDeviceResultSchema = z
    .object({
        id: z.string().min(1).max(256),
        pushEncryptionType: z.literal(FCM_PUSH_ENCRYPTION_TYPE).optional()
    })
    .strict();
const RemoveDeviceResultSchema = z.object({ removed: z.string().min(1).max(256) }).strict();

const GetConfigExampleOutput = SanitizedConfigResultSchema.parse(sanitizeConfig(DEFAULT_CONFIG));
const GetConfigSnapshotExampleOutput = ConfigSnapshotResultSchema.parse({
    authority: {
        generation: "00000000-0000-4000-8000-000000000000",
        revision: 0
    },
    config: GetConfigExampleOutput
});

const MAX_REGISTERED_DEVICES = 256;
const DEVICE_REGISTRATION_LIMIT_MESSAGE =
    "registered device limit reached; remove an existing device before adding another";
const DEVICE_REGISTRATION_LIMIT_ERROR = {
    status: 409,
    description: "The installation already has the maximum number of distinct push delivery targets.",
    type: "device_registration_limit",
    retryable: false,
    exampleMessage: DEVICE_REGISTRATION_LIMIT_MESSAGE,
    fallbackMessage: DEVICE_REGISTRATION_LIMIT_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_TARGET_ALREADY_OWNED_MESSAGE = "push delivery target is already owned by another device";
const DEVICE_TARGET_ALREADY_OWNED_ERROR = {
    status: 409,
    description: "A scoped device tried to claim a push target already bound to another row.",
    type: "device_target_owned",
    retryable: false,
    exampleMessage: DEVICE_TARGET_ALREADY_OWNED_MESSAGE,
    fallbackMessage: DEVICE_TARGET_ALREADY_OWNED_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_SELF_ONLY_MESSAGE = "device credential may remove only its own push registration";
const DEVICE_SELF_ONLY_ERROR = {
    status: 403,
    description: "A scoped device tried to remove another device's push registration.",
    type: "device_self_only",
    retryable: false,
    exampleMessage: DEVICE_SELF_ONLY_MESSAGE,
    fallbackMessage: DEVICE_SELF_ONLY_MESSAGE
} as const satisfies OperationErrorContract;

class DeviceRegistrationLimitError extends Error {
    readonly status = DEVICE_REGISTRATION_LIMIT_ERROR.status;
    readonly type = DEVICE_REGISTRATION_LIMIT_ERROR.type;

    constructor() {
        super(DEVICE_REGISTRATION_LIMIT_MESSAGE);
        this.name = "DeviceRegistrationLimitError";
    }
}

class DeviceTargetAlreadyOwnedError extends Error {
    readonly status = DEVICE_TARGET_ALREADY_OWNED_ERROR.status;
    readonly type = DEVICE_TARGET_ALREADY_OWNED_ERROR.type;

    constructor() {
        super(DEVICE_TARGET_ALREADY_OWNED_MESSAGE);
        this.name = "DeviceTargetAlreadyOwnedError";
    }
}

class DeviceSelfOnlyError extends Error {
    readonly status = DEVICE_SELF_ONLY_ERROR.status;
    readonly type = DEVICE_SELF_ONLY_ERROR.type;

    constructor() {
        super(DEVICE_SELF_ONLY_MESSAGE);
        this.name = "DeviceSelfOnlyError";
    }
}

/** Device registration — the pluggable-provider model surfaces here as a
 *  discriminated union, so validation enforces the right field per provider. */
const RegisterDeviceInput = z.discriminatedUnion("provider", [
    z.object({
        name: z.string().min(1).max(256),
        provider: z.literal("fcm"),
        token: z.string().min(1).max(4096),
        pushEncryption: z
            .object({
                type: z.literal(FCM_PUSH_ENCRYPTION_TYPE),
                key: z
                    .string()
                    .length(FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH)
                    .refine(isCanonicalFcmPushEncryptionKey, {
                        message: "key must be canonical base64url for exactly 32 bytes"
                    })
            })
            .strict()
            .optional()
    }),
    z.object({
        name: z.string().min(1).max(256),
        provider: z.literal("webpush"),
        subscription: z.object({
            // The endpoint is fetched server-side on every push, so it's an SSRF sink: a
            // device could register an endpoint pointed at the daemon's own admin API or a
            // cloud metadata IP (169.254.169.254). Require a public HTTPS host (audit F16).
            endpoint: z
                .string()
                .max(4096)
                .url()
                .refine(isPublicHttpsUrl, { message: "endpoint must be a public HTTPS host" }),
            keys: z.object({
                p256dh: z
                    .string()
                    .max(1024)
                    .refine(isValidWebPushP256dh, { message: "p256dh must be a valid P-256 public key" }),
                auth: z
                    .string()
                    .max(1024)
                    .refine(isValidWebPushAuth, { message: "auth must be a 16-byte Web Push secret" })
            })
        })
    })
]);
type RegisterDeviceInputValue = z.infer<typeof RegisterDeviceInput>;

function hasSameDeliveryTarget(device: Device, input: RegisterDeviceInputValue): boolean {
    if (input.provider === "fcm") return device.provider === "fcm" && device.token === input.token;
    return device.provider === "webpush" && device.subscription.endpoint === input.subscription.endpoint;
}

function deliveryTargetKey(device: Device): string {
    return device.provider === "fcm" ? `fcm:${device.token}` : `webpush:${device.subscription.endpoint}`;
}

function compareDeviceSurvivors(left: Device, right: Device): number {
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

interface EnvironmentSnapshot {
    platform: string;
    node: string;
    findmyNeedsKeys: boolean;
    isMinMonterey: boolean;
}

export interface CoreOperationDeps {
    configStore: ConfigStore;
    configService: Pick<ConfigService, "snapshot">;
    version: string;
    now?: () => number;
    /**
     * Whether this installation can resolve an RCS sidecar launch command. Defaults to false so
     * builds that do not wire the sidecar never advertise a capability they cannot provide.
     */
    rcsAvailable?: () => boolean;
    /** Current compatibility state for reusable query-string credentials. Defaults to enabled. */
    legacyQueryAuthEnabled?: () => boolean;
    /** Injectable only so the environment contract can be tested without depending on the host OS. */
    environmentSnapshot?: () => EnvironmentSnapshot;
    /** Current product capability snapshot, derived by the composition root from runtime/build facts. */
    capabilityMatrix?: () => z.input<typeof AdminCapabilityMatrixResultSchema>;
    /** Shared test-push pipeline. Optional for composition/tests without a notification registry. */
    testPush?: () => Promise<{
        total: number;
        sent: number;
        failed: number;
        errors: string[];
        configured: boolean;
    }>;
    /**
     * Whether deletion detection is active (the DeletedMessageReader is enabled = this macOS has
     * the `chat_recoverable_message_join` table). Surfaced as `supports_message_deleted` so the app
     * can gate its `message-deleted` handling (schema-gaps P6). Optional/defaults to false — a
     * degraded read path or an older macOS reports the capability off.
     */
    supportsMessageDeleted?: boolean;
    /** Whether the live chat.db schema can return routable bounded message text hits. */
    supportsMessageSearch?: boolean;
}

/**
 * A representative slice of operations, each defined once and exposed on both
 * transports. The full ~39-handler surface is migrated incrementally by adding
 * operations here; the adapters and auth never change.
 */
export function buildCoreOperations(deps: CoreOperationDeps): Operation[] {
    const now = deps.now ?? (() => Date.now());
    const environmentSnapshot =
        deps.environmentSnapshot ??
        (() => ({
            platform: process.platform,
            node: process.versions.node,
            findmyNeedsKeys: isMinSonoma14_4(),
            isMinMonterey: detectMacOSVersion().major >= 12
        }));
    const capabilityMatrix =
        deps.capabilityMatrix ??
        (() => buildAdminCapabilityMatrix({
            platform: process.platform,
            architecture: process.arch,
            deploymentMode: "headless",
            primaryListener: "loopback",
            localAdminAvailable: false,
            readPathAvailable: false,
            privateApiAvailable: false,
            rcsAvailable: false,
            zrokAvailable: false,
            autoStartAvailable: false
        }));
    const listDevicesContract = AdminDashboardOperations.listDevices;
    const sendTestNotificationContract = AdminDashboardOperations.sendTestNotification;
    const removeDeviceContract = AdminDashboardOperations.removeDevice;
    const purgeDevicesContract = AdminDashboardOperations.purgeDevices;
    let registerDeviceTail: Promise<void> = Promise.resolve();
    const serializeDeviceRegistration = <T>(work: () => Promise<T>): Promise<T> => {
        const admitted = registerDeviceTail.then(work);
        // Keep this registry's next admission usable even when the current store mutation rejects.
        registerDeviceTail = admitted.then(
            () => undefined,
            () => undefined
        );
        return admitted;
    };
    return [
        defineContractOperation({
            name: "ping",
            method: "GET",
            path: "/api/v1/ping",
            auth: false,
            input: NoInput,
            outputSchema: PingResultSchema,
            examples: [{ name: "alive", input: {}, output: { pong: true } }],
            summary: "Liveness check",
            handler: () => ({ pong: true as const })
        }),
        defineContractOperation({
            name: "server-info",
            method: "GET",
            path: "/api/v1/server/info",
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            outputSchema: ServerInfoResultSchema,
            examples: [
                {
                    name: "base-capabilities",
                    input: {},
                    output: {
                        version: "2.0.15",
                        server_version: "2.0.15",
                        os_version: "Sequoia 15.5",
                        private_api: false,
                        proxy_service: null,
                        supports_header_auth: true,
                        supports_socket_auth: true,
                        supports_download_grants: true,
                        supports_fcm_device_encryption: true,
                        supports_scoped_device_credentials: true,
                        legacy_query_auth: false,
                        legacy_query_auth_deprecated: true,
                        legacy_query_auth_removal_date: LEGACY_QUERY_AUTH_REMOVAL_DATE,
                        supports_message_deleted: true,
                        supports_message_search: true,
                        supports_send_contact: false,
                        supports_icloud_account: false,
                        rcs: false,
                        supports_error_log_upload: false
                    }
                }
            ],
            summary: "Server version and metadata",
            handler: () => {
                const cfg = deps.configStore.getConfig();
                const info = {
                    version: deps.version,
                    server_version: deps.version, // the field name upstream/the app reads
                    os_version: macOSVersionString(), // e.g. "Sequoia 15.5" for the app's macOS row
                    // The opaque helper is retired; no runtime dependency may promote this flag.
                    private_api: false,
                    proxy_service: cfg.tunnelProvider === "none" ? null : cfg.tunnelProvider,
                    // REST accepts Authorization: Bearer. Socket.IO uses its reviewed handshake
                    // auth/query fields; it does not claim to consume the HTTP Authorization header.
                    supports_header_auth: true,
                    supports_socket_auth: true,
                    supports_download_grants: true,
                    // A key-aware client must see this capability and the matching registration
                    // acknowledgement. Stripping the optional registration extension can therefore
                    // produce only a detectable metadata-only result, never a legacy ciphertext.
                    supports_fcm_device_encryption: true,
                    supports_scoped_device_credentials: true,
                    legacy_query_auth: deps.legacyQueryAuthEnabled?.() ?? false,
                    legacy_query_auth_deprecated: true,
                    legacy_query_auth_removal_date: LEGACY_QUERY_AUTH_REMOVAL_DATE,
                    // Deletion detection active (Recently-Deleted table present + reader enabled),
                    // so clients may subscribe to `message-deleted` (schema-gaps P6).
                    supports_message_deleted: deps.supportsMessageDeleted ?? false,
                    // Search is advertised only when the live schema supports message identity,
                    // portable ordering, visibility filtering, and mandatory chat routing.
                    supports_message_search: deps.supportsMessageSearch ?? false,
                    // The iMessage `send-contact` path dispatches a generated vCard through the
                    // retired helper, so the legacy cross-service capability must stay unavailable.
                    supports_send_contact: false,
                    // The `icloud/account` endpoints require the retired Private API helper, so this
                    // build cannot advertise account info or send-from alias discovery.
                    supports_icloud_account: false,
                    // RCS is a usable client capability only when the operator enabled it AND this
                    // ARM64 installation can actually launch its reviewed sidecar.
                    rcs: cfg.rcsEnabled && (deps.rcsAvailable?.() ?? false),
                    // Live capability: the app uploads client error reports only when the operator
                    // has turned ingestion on.
                    supports_error_log_upload: cfg.errorLogIngestionEnabled
                } satisfies ServerInfoV1;
                return info;
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getEnvironment,
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            examples: [
                {
                    name: "macos-environment",
                    input: {},
                    output: ENVIRONMENT_INFO_FIXTURE
                }
            ],
            summary: "Server runtime and macOS feature-gate status",
            handler: () => ({ version: deps.version, ...environmentSnapshot() })
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getCapabilityMatrix,
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            examples: [
                {
                    name: "packaged-arm64",
                    input: {},
                    output: ADMIN_CAPABILITY_MATRIX_FIXTURE
                }
            ],
            summary: "Product capability maturity, scope, and current runtime availability",
            handler: capabilityMatrix
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getFcmStatus,
            auth: true,
            input: NoInput,
            examples: [
                {
                    name: "configured",
                    input: {},
                    output: FCM_STATUS_CONFIGURED_FIXTURE
                }
            ],
            summary: "Firebase Cloud Messaging configuration status",
            handler: () => {
                const fcm = deps.configStore.getConfig().notifications.fcm;
                const account = parseServiceAccount(fcm.serviceAccount ?? null);
                return {
                    configured: Boolean(account) && fcm.enabled,
                    projectId: account?.projectId ?? null,
                    clientEmail: account?.clientEmail ?? null,
                    oauthClientConfigured: Boolean(fcm.oauthClientId)
                };
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getWebPushStatus,
            auth: true,
            input: NoInput,
            examples: [
                {
                    name: "configured",
                    input: {},
                    output: WEBPUSH_STATUS_CONFIGURED_FIXTURE
                }
            ],
            summary: "Web Push VAPID configuration status",
            handler: () => {
                const webpush = deps.configStore.getConfig().notifications.webpush;
                return {
                    publicKey: webpush.vapidPublicKey || null,
                    enabled: webpush.enabled,
                    configured: Boolean(webpush.vapidPublicKey && webpush.vapidPrivateKey),
                    subject: webpush.vapidSubject ?? ""
                };
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getConfig,
            auth: true,
            deviceScopes: ["server:read"],
            input: AdminDashboardOperations.getConfig.inputSchema,
            outputSchema: AdminDashboardOperations.getConfig.outputSchema,
            examples: [{ name: "default-config", input: {}, output: GetConfigExampleOutput }],
            summary: "Current configuration (secrets stripped)",
            handler: () => sanitizeConfig(deps.configStore.getConfig()) as z.input<typeof SanitizedConfigResultSchema>
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getConfigSnapshot,
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            outputSchema: AdminDashboardOperations.getConfigSnapshot.outputSchema,
            examples: [{ name: "initial-config", input: {}, output: GetConfigSnapshotExampleOutput }],
            summary: "Current configuration with boot-scoped commit authority (secrets stripped)",
            handler: () => {
                const snapshot = deps.configService.snapshot();
                return {
                    authority: snapshot.authority,
                    config: sanitizeConfig(snapshot.config)
                } as z.input<typeof ConfigSnapshotResultSchema>;
            }
        }),
        defineContractOperation({
            name: listDevicesContract.name,
            method: listDevicesContract.method,
            path: listDevicesContract.path,
            auth: true,
            input: NoInput,
            outputSchema: listDevicesContract.outputSchema,
            examples: [
                {
                    name: "registered-devices",
                    input: {},
                    output: LIST_DEVICES_SUCCESS_FIXTURE
                }
            ],
            summary: "Registered push devices (safe metadata only)",
            handler: async () => ({ devices: (await deps.configStore.listDevices()).map(toDeviceSummary) })
        }),
        defineContractOperation({
            name: sendTestNotificationContract.name,
            method: sendTestNotificationContract.method,
            path: sendTestNotificationContract.path,
            auth: true,
            adminOnly: true,
            input: NoInput,
            outputSchema: sendTestNotificationContract.outputSchema,
            examples: [
                {
                    name: "delivery-counts",
                    input: {},
                    output: SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE
                }
            ],
            summary: "Send one test notification to each registered delivery target",
            handler: async () => {
                const result = deps.testPush
                    ? await deps.testPush()
                    : { total: 0, sent: 0, failed: 0, errors: [], configured: false };
                return {
                    total: result.total,
                    sent: result.sent,
                    failed: result.failed,
                    configured: result.configured
                };
            }
        }),
        defineContractOperation({
            name: "register-device",
            method: "POST",
            path: "/api/v1/devices",
            auth: true,
            deviceScopes: ["push:self"],
            input: RegisterDeviceInput,
            outputSchema: RegisterDeviceResultSchema,
            errors: [DEVICE_REGISTRATION_LIMIT_ERROR, DEVICE_TARGET_ALREADY_OWNED_ERROR],
            examples: [
                {
                    name: "fcm-device",
                    input: { name: "Example phone", provider: "fcm", token: "example-registration-token" },
                    output: { id: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Register a device for push (any provider)",
            handler: async (ctx, input) =>
                await serializeDeviceRegistration(async () => {
                    const devices = await deps.configStore.listDevices();
                    const principal = ctx.principal;
                    if (principal?.kind === "device") {
                        const owned = devices.find(device => device.id === principal.deviceId);
                        const targetOwner = devices.find(
                            device => device.id !== principal.deviceId && hasSameDeliveryTarget(device, input)
                        );
                        if (targetOwner) throw new DeviceTargetAlreadyOwnedError();
                        if (
                            owned === undefined &&
                            new Set(devices.map(device => deliveryTargetKey(device))).size >= MAX_REGISTERED_DEVICES
                        ) {
                            throw new DeviceRegistrationLimitError();
                        }
                        const pushEncryptionKey =
                            input.provider === "fcm" ? input.pushEncryption?.key : undefined;
                        const base = {
                            id: principal.deviceId,
                            name: input.name,
                            createdAt: owned?.createdAt ?? now(),
                            ...(owned === undefined ? {} : { lastActiveAt: now() })
                        };
                        const device: Device = input.provider === "fcm"
                            ? {
                                  ...base,
                                  provider: "fcm",
                                  token: input.token,
                                  ...(pushEncryptionKey === undefined ? {} : { pushEncryptionKey })
                              }
                            : { ...base, provider: "webpush", subscription: input.subscription };
                        await deps.configStore.upsertDevice(device);
                        return {
                            id: device.id,
                            ...(pushEncryptionKey === undefined
                                ? {}
                                : { pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE })
                        };
                    }
                    const matches = devices
                        .filter(device => hasSameDeliveryTarget(device, input))
                        .sort(compareDeviceSurvivors);
                    // A legacy refresh has no replacement key. If a restored/legacy database has
                    // duplicate rows for one FCM target, retain an already-enrolled row instead of
                    // deleting its key merely because an older metadata-only duplicate sorts first.
                    const keep =
                        input.provider === "fcm" && input.pushEncryption === undefined
                            ? matches.find(
                                  device =>
                                      device.provider === "fcm" &&
                                      device.pushEncryptionKey !== undefined
                              ) ?? matches[0]
                            : matches[0];
                    if (
                        keep === undefined &&
                        new Set(devices.map(device => deliveryTargetKey(device))).size >= MAX_REGISTERED_DEVICES
                    ) {
                        throw new DeviceRegistrationLimitError();
                    }
                    const base = {
                        id: keep?.id ?? randomUUID(),
                        name: input.name,
                        createdAt: keep?.createdAt ?? now(),
                        ...(keep === undefined ? {} : { lastActiveAt: now() })
                    };
                    const pushEncryptionKey =
                        input.provider === "fcm" ? input.pushEncryption?.key : undefined;
                    const device: Device =
                        input.provider === "fcm"
                            ? {
                                  ...base,
                                  provider: "fcm",
                                  token: input.token,
                                  ...(pushEncryptionKey === undefined ? {} : { pushEncryptionKey })
                              }
                            : { ...base, provider: "webpush", subscription: input.subscription };

                    // The store has no multi-row transaction. Commit the deterministic survivor
                    // first, then surface any duplicate-cleanup failure so a later registration can
                    // retry cleanup without ever deleting the one valid delivery target.
                    await deps.configStore.upsertDevice(device);
                    for (const duplicate of matches) {
                        if (duplicate.id !== device.id) await deps.configStore.removeDevice(duplicate.id);
                    }
                    return {
                        id: device.id,
                        ...(pushEncryptionKey === undefined
                            ? {}
                            : { pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE })
                    };
                })
        }),
        defineContractOperation({
            name: removeDeviceContract.name,
            method: removeDeviceContract.method,
            path: removeDeviceContract.path,
            auth: true,
            adminOnly: true,
            input: removeDeviceContract.inputSchema,
            outputSchema: removeDeviceContract.outputSchema,
            examples: [
                {
                    name: "removed-device",
                    input: { id: DEVICE_SUMMARY_FIXTURE.id },
                    output: { removed: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Remove one registered push device as a local administrator",
            handler: async (_ctx, input) => {
                await deps.configStore.removeDevice(input.id);
                return { removed: input.id };
            }
        }),
        defineContractOperation({
            name: purgeDevicesContract.name,
            method: purgeDevicesContract.method,
            path: purgeDevicesContract.path,
            auth: true,
            adminOnly: true,
            input: NoInput,
            outputSchema: purgeDevicesContract.outputSchema,
            examples: [{ name: "purged", input: {}, output: PURGE_DEVICES_SUCCESS_FIXTURE }],
            summary: "Remove every registered push device",
            handler: async () => ({ removed: await deps.configStore.purgeDevices() })
        }),
        defineContractOperation({
            name: "remove-device",
            method: "DELETE",
            path: "/api/v1/devices/:id",
            auth: true,
            deviceScopes: ["push:self"],
            input: z.object({ id: z.string().min(1) }),
            outputSchema: RemoveDeviceResultSchema,
            errors: [DEVICE_SELF_ONLY_ERROR],
            examples: [
                {
                    name: "removed-device",
                    input: { id: DEVICE_SUMMARY_FIXTURE.id },
                    output: { removed: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Remove a registered device",
            handler: async (ctx, input) => {
                if (ctx.principal?.kind === "device" && input.id !== ctx.principal.deviceId) {
                    throw new DeviceSelfOnlyError();
                }
                await deps.configStore.removeDevice(input.id);
                return { removed: input.id };
            }
        })
    ];
}

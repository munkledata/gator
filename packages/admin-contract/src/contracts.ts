import { z } from "zod";
import {
    MESSAGE_ATTRIBUTED_BODY_MAX_RUNS,
    MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES,
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES,
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES,
    STATS_RANGES
} from "@bluebubbles/protocol";
import {
    ADMIN_CAPABILITY_ARCHITECTURE_VALUES,
    ADMIN_CAPABILITY_DEFINITIONS,
    ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES,
    ADMIN_CAPABILITY_LISTENER_VALUES,
    ADMIN_CAPABILITY_LIVE_VALIDATION_VALUES,
    ADMIN_CAPABILITY_STATUS_VALUES,
    ADMIN_CAPABILITY_TRANSPORT_VALUES,
    ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES,
    isAllowedDynamicUnavailableReasonForCapability,
    liveValidationForCapabilityStatus,
    requiredRuntimeUnavailableReasonForCapability,
    staticUnavailableReasonForCapability,
    type AdminCapabilityId
} from "./capabilities";
import {
    AUTO_START_METHOD_VALUES,
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
    CONFIG_PORT_MAX,
    CONFIG_PORT_MIN,
    LEGACY_AUTO_START_METHOD_VALUES,
    LEGACY_TUNNEL_PROVIDER_VALUES,
    MESSAGE_BACKUP_DESTINATION_TYPE_VALUES,
    MESSAGE_BACKUP_INTERVAL_VALUES,
    RCS_PING_MINUTES_MAX,
    RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS,
    RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    RETIRED_ZROK_CONFIG_KEYS,
    RETIRED_ZROK_TOKEN_CONFIG_KEYS,
    SETUP_STATE_VALUES,
    TLS_MODE_VALUES,
    TUNNEL_PROVIDER_VALUES
} from "./configFields";
import {
    ACCEPTED_CONFIG_PATCH_KEYS,
    hasOnlyAcceptedConfigPatchKeys,
    type AcceptedConfigPatchKey
} from "./configPatchKeys";
import {
    DEVICE_CREDENTIAL_SCOPE_VALUES,
    isDeviceCredentialToken,
    type DeviceCredentialScope
} from "./deviceCredentials";
import {
    AdminDashboardRoutes,
    AUTO_START_RUNTIME_STATES,
    FIREBASE_SETUP_ERROR_MESSAGES,
    FIREBASE_SETUP_MISSING_CLIENT_MESSAGE,
    FIREBASE_SETUP_START_FAILED_MESSAGE,
    isCanonicalGloballyPublicIpv4,
    isCanonicalBase64,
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
    RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH,
    WEBPUSH_SUBJECT_VALIDATION_MESSAGE
} from "./routes";
export {
    AUTO_START_RUNTIME_STATES,
    FIREBASE_SETUP_ERROR_MESSAGES,
    FIREBASE_SETUP_MISSING_CLIENT_MESSAGE,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    FIREBASE_SETUP_START_FAILED_MESSAGE,
    isCanonicalGloballyPublicIpv4,
    isCanonicalBase64,
    isCanonicalLanServerAddress,
    isCanonicalRfc1918Ipv4,
    isBoundedAbsoluteFindMyImportPath,
    isCredentialFreeHttpsUrl,
    isPublicHttpsUrl,
    isGoogleFirebaseConsentUrl,
    isBoundedRcsPhoneId,
    isRcsPairingEmoji,
    isRcsLastPhoneResponse,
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
    RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH,
    WEBPUSH_SUBJECT_VALIDATION_MESSAGE
} from "./routes";

/**
 * Dashboard timestamps cross the wire as integer Unix milliseconds. Convert them to `Date` only
 * at the rendering boundary; accepting date strings here would let server and UI contracts drift.
 */
export const UnixTimeMillisecondsSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export type UnixTimeMilliseconds = z.infer<typeof UnixTimeMillisecondsSchema>;

export const NonNegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * Any whole number, however large. Zod 4's `.int()` also rejects whole numbers beyond 2^53 - 1, but
 * the fields that use this have always accepted any whole number (Zod 3's `.int()`), and stored
 * settings must keep loading. The metadata keeps them `type: "integer"` in the API document.
 */
export const WholeNumberSchema = z
    .number()
    .refine(Number.isInteger, "Expected integer, received float")
    .meta({ type: "integer" });

/**
 * A string check: at most `maximum` UTF-16 code units, which is what `value.length` and Zod 3's
 * `.max()` count. Zod 4's `.max()` counts code points instead, so an emoji (one code point, two
 * units) counts once there. Add it after `.max(maximum)`, which keeps `maxLength` in the API
 * document, on a field whose saved value the server checks again with `value.length`.
 */
export const maxUtf16Units = (maximum: number) =>
    z.refine<string>(
        value => value.length <= maximum,
        `Too big: expected string to have <=${maximum} UTF-16 code units`
    );

/** Legacy config reads retain their open query surface for older local-admin callers. */
export const GetConfigInputSchema = z.object({}).passthrough();
export type GetConfigInput = z.infer<typeof GetConfigInputSchema>;

const RETIRED_CONFIG_KEYS = [
    ...RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    ...RETIRED_ZROK_CONFIG_KEYS,
    ...RETIRED_ZROK_TOKEN_CONFIG_KEYS,
    ...RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS
] as const;

const UpdateConfigOwnPropertyGuardSchema = z.unknown().superRefine((value, context) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    let hasRetiredField = false;
    for (const key of RETIRED_CONFIG_KEYS) {
        if (!Object.hasOwn(record, key)) continue;
        hasRetiredField = true;
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: "Retired fields cannot be updated through configuration"
        });
    }
    if (hasRetiredField) return;
    if (hasOnlyAcceptedConfigPatchKeys(value)) return;
    context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Unsupported fields cannot be updated through configuration"
    });
});

const UpdateConfigInputShape = Object.fromEntries(
    ACCEPTED_CONFIG_PATCH_KEYS.map(key => [key, z.unknown().optional()])
) as Record<AcceptedConfigPatchKey, z.ZodOptional<z.ZodUnknown>>;

interface OrderedConfigPatchEntry {
    key: AcceptedConfigPatchKey;
    index: number;
    value: unknown;
}

function attachConfigPatchOrder(value: unknown): unknown {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entryValue], index) => [
            key,
            {
                key: key as AcceptedConfigPatchKey,
                index,
                value: entryValue
            } satisfies OrderedConfigPatchEntry
        ])
    );
}

const FiniteUpdateConfigInputSchema = z
    .preprocess(attachConfigPatchOrder, z.object(UpdateConfigInputShape).strict())
    .transform(tagged => {
        // A finite Zod object emits schema order, but the compatibility converter needs the
        // caller's last spelling. Temporary positions let us validate the closed key set first,
        // then rebuild only the accepted entries that were actually present in request order.
        const entries = Object.values(tagged) as OrderedConfigPatchEntry[];
        entries.sort((left, right) => left.index - right.index);
        return Object.fromEntries(entries.map(entry => [entry.key, entry.value]));
    });

// Inspect the raw object first so an unknown own `undefined` field cannot disappear during object
// parsing. The raw guard runs before order metadata is attached; the finite strict object closes the
// key set and documents it in OpenAPI. The daemon remains authoritative for opaque values and nested
// notification data.
export const UpdateConfigInputSchema: z.ZodType<Record<string, unknown>, unknown> =
    UpdateConfigOwnPropertyGuardSchema.pipe(FiniteUpdateConfigInputSchema);
export type UpdateConfigInput = z.infer<typeof UpdateConfigInputSchema>;

const ConfigPortSchema = z.number().int().min(CONFIG_PORT_MIN).max(CONFIG_PORT_MAX);
const CloudflareDdnsIntervalSecondsSchema = z
    .number()
    .finite()
    .int()
    .min(CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS)
    .max(CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS);
const PositiveConfigIntegerSchema = WholeNumberSchema.min(1);
const RcsPingMinutesSchema = z.number().int().min(1).max(RCS_PING_MINUTES_MAX);
const AutoStartMethodSchema = z.enum(AUTO_START_METHOD_VALUES);
const LegacyAutoStartMethodAliasSchema = z.enum(LEGACY_AUTO_START_METHOD_VALUES);
const TunnelProviderSchema = z.enum(TUNNEL_PROVIDER_VALUES);
const LegacyTunnelProviderAliasSchema = z.enum(LEGACY_TUNNEL_PROVIDER_VALUES);
const ConfigTlsModeSchema = z.enum(TLS_MODE_VALUES);
const MessageBackupDestinationTypeSchema = z.enum(MESSAGE_BACKUP_DESTINATION_TYPE_VALUES);
const MessageBackupIntervalSchema = z.enum(MESSAGE_BACKUP_INTERVAL_VALUES);

const PublicNotificationConfigSchema = z
    .object({
        defaultProvider: z.enum(["fcm", "webpush"]),
        fcm: z
            .object({
                enabled: z.boolean(),
                oauthClientId: z.string().optional()
            })
            .strict(),
        webpush: z
            .object({
                enabled: z.boolean(),
                vapidPublicKey: z.string().optional(),
                vapidSubject: z.string().optional()
            })
            .strict()
    })
    .strict();

/**
 * Exact credential-free configuration projection returned by both config endpoints. Canonical
 * fields are required; reviewed compatibility aliases are optional because they exist only when an
 * older persisted row still carries them. New daemon config fields remain private until explicitly
 * reviewed here.
 */
export const SanitizedConfigResultSchema = z
    .object({
        configSchemaVersion: z.literal(1),
        setupState: z.enum(SETUP_STATE_VALUES),
        /** Credential-free signal; the reusable password/verifier itself is never projected. */
        passwordConfigured: z.boolean(),
        socketPort: ConfigPortSchema,
        serverAddress: z.string(),
        autoCaffeinate: z.boolean(),
        autoStart: z.boolean(),
        autoStartMethod: AutoStartMethodSchema,
        enablePrivateApi: z.boolean(),
        enableFtPrivateApi: z.boolean(),
        encryptComs: z.boolean(),
        tunnelProvider: TunnelProviderSchema,
        cloudflareDdnsEnabled: z.boolean(),
        cloudflareDdnsRecord: z.string(),
        cloudflareDdnsZone: z.string(),
        cloudflareDdnsProxied: z.boolean(),
        cloudflareDdnsIntervalSeconds: CloudflareDdnsIntervalSecondsSchema,
        tlsEnabled: z.boolean(),
        tlsPort: ConfigPortSchema,
        tlsMode: ConfigTlsModeSchema,
        tlsCertPath: z.string(),
        tlsKeyPath: z.string(),
        tlsDomain: z.string(),
        acmeEmail: z.string(),
        acmeStaging: z.boolean(),
        rcsEnabled: z.boolean(),
        rcsPingMinutes: RcsPingMinutesSchema,
        rcsReconcileEnabled: z.boolean(),
        rcsDiscoveryMinutes: PositiveConfigIntegerSchema,
        openFindmyOnStartup: z.boolean(),
        messageBackupEnabled: z.boolean(),
        messageBackupDestinationType: MessageBackupDestinationTypeSchema,
        messageBackupFolderPath: z.string(),
        messageBackupSmbUrl: z.string(),
        messageBackupSmbUsername: z.string(),
        messageBackupInterval: MessageBackupIntervalSchema,
        messageBackupRetainSnapshots: PositiveConfigIntegerSchema,
        persistLogs: z.boolean(),
        errorLogIngestionEnabled: z.boolean(),

        proxyService: z.string().nullable().optional(),
        startMinimized: z.boolean().optional(),
        startViaTerminal: z.boolean().optional(),
        useCustomCertificate: z.boolean().optional(),
        facetimeCalling: z.boolean().optional(),
        hideDockIcon: z.boolean().optional(),

        tutorialIsDone: z.boolean(),

        socket_port: ConfigPortSchema.optional(),
        server_address: z.string().optional(),
        auto_caffeinate: z.boolean().optional(),
        auto_start: z.boolean().optional(),
        auto_start_method: LegacyAutoStartMethodAliasSchema.optional(),
        enable_private_api: z.boolean().optional(),
        enable_ft_private_api: z.boolean().optional(),
        encrypt_coms: z.boolean().optional(),
        tunnel_provider: LegacyTunnelProviderAliasSchema.optional(),
        cloudflare_ddns_enabled: z.boolean().optional(),
        cloudflare_ddns_record: z.string().optional(),
        cloudflare_ddns_zone: z.string().optional(),
        cloudflare_ddns_proxied: z.boolean().optional(),
        cloudflare_ddns_interval_seconds: CloudflareDdnsIntervalSecondsSchema.optional(),
        tls_enabled: z.boolean().optional(),
        tls_port: ConfigPortSchema.optional(),
        tls_mode: ConfigTlsModeSchema.optional(),
        tls_cert_path: z.string().optional(),
        tls_key_path: z.string().optional(),
        tls_domain: z.string().optional(),
        acme_email: z.string().optional(),
        acme_staging: z.boolean().optional(),
        rcs_enabled: z.boolean().optional(),
        rcs_ping_minutes: RcsPingMinutesSchema.optional(),
        rcs_reconcile_enabled: z.boolean().optional(),
        rcs_discovery_minutes: PositiveConfigIntegerSchema.optional(),
        open_findmy_on_startup: z.boolean().optional(),
        message_backup_enabled: z.boolean().optional(),
        message_backup_destination_type: MessageBackupDestinationTypeSchema.optional(),
        message_backup_folder_path: z.string().optional(),
        message_backup_smb_url: z.string().optional(),
        message_backup_smb_username: z.string().optional(),
        message_backup_interval: MessageBackupIntervalSchema.optional(),
        message_backup_retain_snapshots: PositiveConfigIntegerSchema.optional(),
        persist_logs: z.boolean().optional(),
        error_log_ingestion_enabled: z.boolean().optional(),

        proxy_service: z.string().nullable().optional(),
        start_minimized: z.boolean().optional(),
        start_via_terminal: z.boolean().optional(),
        use_custom_certificate: z.boolean().optional(),
        facetime_calling: z.boolean().optional(),
        hide_dock_icon: z.boolean().optional(),

        tutorial_is_done: z.boolean(),
        notifications: PublicNotificationConfigSchema
    })
    .strict();
export type SanitizedConfigResult = z.infer<typeof SanitizedConfigResultSchema>;

/** Identifies one daemon boot and the ordered configuration commit within that boot. */
export const ConfigAuthoritySchema = z
    .object({
        generation: z.guid(),
        revision: NonNegativeSafeIntegerSchema
    })
    .strict();
export type ConfigAuthority = z.infer<typeof ConfigAuthoritySchema>;

/** Credential-free configuration paired with the daemon authority that produced it. */
export const ConfigSnapshotResultSchema = z
    .object({
        authority: ConfigAuthoritySchema,
        config: SanitizedConfigResultSchema
    })
    .strict();
export type ConfigSnapshotResult = z.infer<typeof ConfigSnapshotResultSchema>;

/**
 * Compile-time dashboard patch surface. The runtime key table additionally retains the two active
 * legacy Zrok enablement fields for older JavaScript callers without advertising them as current
 * UI inputs.
 */
export type ConfigPatch = Readonly<
    Partial<Omit<SanitizedConfigResult, "passwordConfigured">> & {
        config_schema_version?: 1;
        setup_state?: "required" | "complete";
        password?: string;
        cloudflareDdnsApiToken?: string;
        messageBackupSmbPassword?: string;
        cloudflare_ddns_api_token?: string;
        message_backup_smb_password?: string;
    }
>;

export const EnvironmentInfoSchema = z
    .object({
        version: z.string().min(1).max(128),
        platform: z.string().min(1).max(64),
        node: z.string().min(1).max(128),
        findmyNeedsKeys: z.boolean(),
        isMinMonterey: z.boolean()
    })
    .strict();
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

const AdminCapabilityIdSchema = z.enum([
    ADMIN_CAPABILITY_DEFINITIONS[0].id,
    ...ADMIN_CAPABILITY_DEFINITIONS.slice(1).map(definition => definition.id)
] as [AdminCapabilityId, ...AdminCapabilityId[]]);
const AdminCapabilityDefinitionShape = {
    id: AdminCapabilityIdSchema,
    label: z.string().min(1).max(128),
    description: z.string().min(1).max(512),
    status: z.enum(ADMIN_CAPABILITY_STATUS_VALUES),
    transports: z.array(z.enum(ADMIN_CAPABILITY_TRANSPORT_VALUES)).max(ADMIN_CAPABILITY_TRANSPORT_VALUES.length),
    listeners: z.array(z.enum(ADMIN_CAPABILITY_LISTENER_VALUES)).max(ADMIN_CAPABILITY_LISTENER_VALUES.length),
    architectures: z
        .array(z.enum(ADMIN_CAPABILITY_ARCHITECTURE_VALUES))
        .min(1)
        .max(ADMIN_CAPABILITY_ARCHITECTURE_VALUES.length),
    modes: z
        .array(z.enum(ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES))
        .min(1)
        .max(ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES.length),
    liveValidation: z.enum(ADMIN_CAPABILITY_LIVE_VALIDATION_VALUES)
};
const AdminAvailableCapabilitySchema = z
    .object({
        ...AdminCapabilityDefinitionShape,
        availability: z.literal("available"),
        unavailableReason: z.null()
    })
    .strict();
const AdminUnavailableCapabilitySchema = z
    .object({
        ...AdminCapabilityDefinitionShape,
        availability: z.literal("unavailable"),
        unavailableReason: z.enum(ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES)
    })
    .strict();
const AdminCapabilityEntrySchema = z.discriminatedUnion("availability", [
    AdminAvailableCapabilitySchema,
    AdminUnavailableCapabilitySchema
]);

const sameOrderedValues = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);

/** Strict, ordered capability matrix returned from daemon-owned runtime/build facts. */
export const AdminCapabilityMatrixResultSchema = z
    .object({
        schemaVersion: z.literal(1),
        runtime: z
            .object({
                platform: z.enum(["darwin", "other"]),
                architecture: z.enum(["arm64", "x64", "other"]),
                deploymentMode: z.enum(ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES),
                primaryListener: z.enum(["loopback", "all_interfaces"]),
                localAdminAvailable: z.boolean()
            })
            .strict(),
        capabilities: z.array(AdminCapabilityEntrySchema).length(ADMIN_CAPABILITY_DEFINITIONS.length)
    })
    .strict()
    .superRefine((matrix, context) => {
        matrix.capabilities.forEach((entry, index) => {
            const expected = ADMIN_CAPABILITY_DEFINITIONS[index];
            if (
                !expected ||
                entry.id !== expected.id ||
                entry.label !== expected.label ||
                entry.description !== expected.description ||
                entry.status !== expected.status ||
                entry.liveValidation !== liveValidationForCapabilityStatus(expected.status) ||
                !sameOrderedValues(entry.transports, expected.transports) ||
                !sameOrderedValues(entry.listeners, expected.listeners) ||
                !sameOrderedValues(entry.architectures, expected.architectures) ||
                !sameOrderedValues(entry.modes, expected.modes)
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index],
                    message: "Capability definition does not match the shared catalog"
                });
            }
            if (
                entry.status === "unsupported" &&
                (entry.availability !== "unavailable" || entry.unavailableReason !== "unsupported")
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index, "availability"],
                    message: "Unsupported capabilities must remain unavailable"
                });
            }
            if (
                entry.status === "deferred" &&
                (entry.availability !== "unavailable" || entry.unavailableReason !== "deferred")
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index, "availability"],
                    message: "Deferred capabilities must remain unavailable"
                });
            }
            const staticUnavailableReason = expected
                ? staticUnavailableReasonForCapability(expected, matrix.runtime)
                : null;
            const requiredRuntimeUnavailableReason =
                expected && !staticUnavailableReason
                    ? requiredRuntimeUnavailableReasonForCapability(expected.id, matrix.runtime)
                    : null;
            if (
                staticUnavailableReason &&
                (entry.availability !== "unavailable" || entry.unavailableReason !== staticUnavailableReason)
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index, "availability"],
                    message: "Capability availability contradicts its static runtime scope"
                });
            }
            if (
                !staticUnavailableReason &&
                requiredRuntimeUnavailableReason &&
                (entry.availability !== "unavailable" || entry.unavailableReason !== requiredRuntimeUnavailableReason)
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index, "availability"],
                    message: "Capability availability contradicts required runtime authority"
                });
            }
            if (
                !staticUnavailableReason &&
                !requiredRuntimeUnavailableReason &&
                entry.availability === "unavailable" &&
                !isAllowedDynamicUnavailableReasonForCapability(entry.id, matrix.runtime, entry.unavailableReason)
            ) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", index, "unavailableReason"],
                    message: "Capability unavailable reason contradicts its dynamic dependency scope"
                });
            }
        });
    });

export const RuntimeIdentityImessageAccountSchema = z.discriminatedUnion("status", [
    z
        .object({
            status: z.literal("detected"),
            address: z.string().min(1).max(RUNTIME_IDENTITY_IMESSAGE_ADDRESS_MAX_LENGTH)
        })
        .strict(),
    z.object({ status: z.literal("not_detected") }).strict(),
    z.object({ status: z.literal("unavailable") }).strict()
]);
export type RuntimeIdentityImessageAccount = z.infer<typeof RuntimeIdentityImessageAccountSchema>;

export const RuntimeIdentityResultSchema = z
    .object({
        computerId: z.string().min(1).max(RUNTIME_IDENTITY_COMPUTER_ID_MAX_LENGTH),
        imessageAccount: RuntimeIdentityImessageAccountSchema
    })
    .strict();
export type RuntimeIdentityResult = z.infer<typeof RuntimeIdentityResultSchema>;

export const AutoStartRuntimeStateSchema = z.enum(AUTO_START_RUNTIME_STATES);
export type AutoStartRuntimeState = z.infer<typeof AutoStartRuntimeStateSchema>;

/** Public Auto Start status excludes executable paths, plist paths, labels, and raw errors. */
export const AutoStartRuntimeStatusSchema = z.union([
    z
        .object({
            configuredMethod: z.null(),
            state: z.literal("not_reconciled")
        })
        .strict(),
    z
        .object({
            configuredMethod: z.literal("login-item"),
            state: z.enum(["reconciling", "enabled_next_login", "program_unavailable", "failed", "outcome_unconfirmed"])
        })
        .strict(),
    z
        .object({
            configuredMethod: z.literal("unset"),
            state: z.enum(["reconciling", "disabled_next_login", "failed", "outcome_unconfirmed"])
        })
        .strict()
]);
export type AutoStartRuntimeStatus = z.infer<typeof AutoStartRuntimeStatusSchema>;

export const ReconcileAutoStartInputSchema = z.object({}).strict();
export type ReconcileAutoStartInput = z.infer<typeof ReconcileAutoStartInputSchema>;

export const KeepAwakeRuntimeStateSchema = z.enum(KEEP_AWAKE_RUNTIME_STATES);
export type KeepAwakeRuntimeState = z.infer<typeof KeepAwakeRuntimeStateSchema>;

/** Public keep-awake status deliberately excludes process IDs, paths, and raw errors. */
export const KeepAwakeRuntimeStatusSchema = z
    .object({
        configuredEnabled: z.boolean(),
        state: KeepAwakeRuntimeStateSchema
    })
    .strict();
export type KeepAwakeRuntimeStatus = z.infer<typeof KeepAwakeRuntimeStatusSchema>;

export const ReconcileKeepAwakeInputSchema = z.object({}).strict();
export type ReconcileKeepAwakeInput = z.infer<typeof ReconcileKeepAwakeInputSchema>;

export const FcmStatusSchema = z
    .object({
        configured: z.boolean(),
        projectId: z.string().min(1).max(256).nullable(),
        clientEmail: z.string().min(1).max(512).nullable(),
        oauthClientConfigured: z.boolean()
    })
    .strict()
    .superRefine((status, context) => {
        if ((status.projectId === null) !== (status.clientEmail === null)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["projectId"],
                message: "projectId and clientEmail must both be present or both be null"
            });
        }
        if (status.configured && status.projectId === null) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["configured"],
                message: "configured FCM status requires an account identity"
            });
        }
    });
export type FcmStatus = z.infer<typeof FcmStatusSchema>;

export const WebPushStatusSchema = z
    .object({
        publicKey: z.string().min(1).max(512).nullable(),
        enabled: z.boolean(),
        configured: z.boolean(),
        subject: z.string().max(2_048)
    })
    .strict()
    .superRefine((status, context) => {
        if (status.configured && status.publicKey === null) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["configured"],
                message: "configured Web Push status requires a public key"
            });
        }
    });
export type WebPushStatus = z.infer<typeof WebPushStatusSchema>;

export const AttachmentCacheInfoSchema = z
    .object({
        count: NonNegativeSafeIntegerSchema,
        size: NonNegativeSafeIntegerSchema
    })
    .strict()
    .superRefine((info, context) => {
        if (info.count === 0 && info.size !== 0) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["size"],
                message: "an empty cache must contain zero bytes"
            });
        }
    });
export type AttachmentCacheInfo = z.infer<typeof AttachmentCacheInfoSchema>;

export const AttachmentCacheClearResultSchema = z
    .object({
        removed: NonNegativeSafeIntegerSchema,
        bytesFreed: NonNegativeSafeIntegerSchema,
        remaining: AttachmentCacheInfoSchema
    })
    .strict()
    .superRefine((result, context) => {
        if (result.removed === 0 && result.bytesFreed !== 0) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["bytesFreed"],
                message: "clearing no files must free zero bytes"
            });
        }
    });
export type AttachmentCacheClearResult = z.infer<typeof AttachmentCacheClearResultSchema>;

export const StatisticsSnapshotInputSchema = z.object({ range: z.enum(STATS_RANGES) }).strict();
export type StatisticsSnapshotInput = z.infer<typeof StatisticsSnapshotInputSchema>;

export const StatisticsSnapshotResultSchema = z
    .object({
        range: z.enum(STATS_RANGES),
        after: UnixTimeMillisecondsSchema.nullable(),
        messageCount: NonNegativeSafeIntegerSchema,
        chatCount: NonNegativeSafeIntegerSchema,
        handleCount: NonNegativeSafeIntegerSchema,
        attachmentCount: NonNegativeSafeIntegerSchema,
        imageCount: NonNegativeSafeIntegerSchema,
        videoCount: NonNegativeSafeIntegerSchema,
        locationCount: NonNegativeSafeIntegerSchema,
        topGroup: z.string().max(2_048),
        bestFriend: z.string().max(2_048)
    })
    .strict()
    .superRefine((snapshot, context) => {
        if ((snapshot.range === "all-time") !== (snapshot.after === null)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["after"],
                message: "after must be null exactly for the all-time range"
            });
        }
    });
export type StatisticsSnapshotResult = z.infer<typeof StatisticsSnapshotResultSchema>;

export const DeviceSummarySchema = z
    .object({
        id: z.string().min(1).max(256),
        name: z.string(),
        provider: z.enum(["fcm", "webpush"]),
        createdAt: UnixTimeMillisecondsSchema,
        lastActiveAt: UnixTimeMillisecondsSchema.optional()
    })
    .strict();
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

export const ListDevicesResultSchema = z.object({ devices: z.array(DeviceSummarySchema) }).strict();
export type ListDevicesResult = z.infer<typeof ListDevicesResultSchema>;

export const SendTestNotificationResultSchema = z
    .object({
        total: NonNegativeSafeIntegerSchema,
        sent: NonNegativeSafeIntegerSchema,
        failed: NonNegativeSafeIntegerSchema,
        configured: z.boolean()
    })
    .strict()
    .superRefine((result, context) => {
        if (result.total !== result.sent + result.failed) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["total"],
                message: "total must equal sent plus failed"
            });
        }
        if (!result.configured && (result.total !== 0 || result.sent !== 0 || result.failed !== 0)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["configured"],
                message: "unconfigured results must have zero counts"
            });
        }
    });
export type SendTestNotificationResult = z.infer<typeof SendTestNotificationResultSchema>;

export const AdminRemoveDeviceInputSchema = z.object({ id: z.string().min(1).max(256) }).strict();
export type AdminRemoveDeviceInput = z.infer<typeof AdminRemoveDeviceInputSchema>;

export const AdminRemoveDeviceResultSchema = z.object({ removed: z.string().min(1).max(256) }).strict();
export type AdminRemoveDeviceResult = z.infer<typeof AdminRemoveDeviceResultSchema>;

export const PurgeDevicesResultSchema = z.object({ removed: WholeNumberSchema.nonnegative() }).strict();
export type PurgeDevicesResult = z.infer<typeof PurgeDevicesResultSchema>;

export const DeviceCredentialScopeSchema = z.enum(DEVICE_CREDENTIAL_SCOPE_VALUES);

export const DeviceCredentialScopesSchema = z
    .array(DeviceCredentialScopeSchema)
    .min(1)
    .max(DEVICE_CREDENTIAL_SCOPE_VALUES.length)
    .superRefine((scopes, context) => {
        if (new Set<DeviceCredentialScope>(scopes).size !== scopes.length) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                message: "credential scopes must be unique"
            });
        }
    });

export const DeviceCredentialSummarySchema = z
    .object({
        id: z.guid(),
        deviceId: z.guid(),
        // The credential store and the dashboard both count the name in UTF-16 units.
        name: z.string().min(1).max(256).check(maxUtf16Units(256)),
        scopes: DeviceCredentialScopesSchema,
        createdAt: UnixTimeMillisecondsSchema,
        lastUsedAt: UnixTimeMillisecondsSchema.nullable(),
        revokedAt: UnixTimeMillisecondsSchema.nullable()
    })
    .strict();
export type DeviceCredentialSummary = z.infer<typeof DeviceCredentialSummarySchema>;

export const ListDeviceCredentialsResultSchema = z
    .object({ credentials: z.array(DeviceCredentialSummarySchema).max(1_024) })
    .strict();
export type ListDeviceCredentialsResult = z.infer<typeof ListDeviceCredentialsResultSchema>;

export const IssueDeviceCredentialInputSchema = z
    .object({
        name: z.string().trim().min(1).max(256).check(maxUtf16Units(256)),
        scopes: DeviceCredentialScopesSchema
    })
    .strict();
export type IssueDeviceCredentialInput = z.infer<typeof IssueDeviceCredentialInputSchema>;

export const IssueDeviceCredentialResultSchema = z
    .object({
        credential: DeviceCredentialSummarySchema,
        /** Returned once. Only its SHA-256 verifier is retained by the daemon. */
        token: z.string().refine(isDeviceCredentialToken, "device credential token is invalid")
    })
    .strict();
export type IssueDeviceCredentialResult = z.infer<typeof IssueDeviceCredentialResultSchema>;

export const RevokeDeviceCredentialInputSchema = z.object({ id: z.guid() }).strict();
export type RevokeDeviceCredentialInput = z.infer<typeof RevokeDeviceCredentialInputSchema>;

export const RevokeDeviceCredentialResultSchema = z
    .object({
        revoked: z.boolean(),
        deviceId: z.guid(),
        deviceRemoved: z.boolean()
    })
    .strict();
export type RevokeDeviceCredentialResult = z.infer<typeof RevokeDeviceCredentialResultSchema>;

export const WebPushSubjectSchema = z.string().transform((value, context) => {
    try {
        return normalizeWebPushSubject(value) as string;
    } catch {
        context.addIssue({ code: z.ZodIssueCode.custom, message: WEBPUSH_SUBJECT_VALIDATION_MESSAGE });
        return z.NEVER;
    }
});
export type WebPushSubject = z.infer<typeof WebPushSubjectSchema>;

export const GenerateVapidKeysInputSchema = z.object({ subject: WebPushSubjectSchema.optional() }).strict();
export type GenerateVapidKeysInput = z.infer<typeof GenerateVapidKeysInputSchema>;

export const GenerateVapidKeysResultSchema = z
    .object({ success: z.literal(true), publicKey: z.string().min(1).max(512) })
    .strict();
export type GenerateVapidKeysResult = z.infer<typeof GenerateVapidKeysResultSchema>;

export const SetWebPushSubjectInputSchema = z.object({ subject: WebPushSubjectSchema }).strict();
export type SetWebPushSubjectInput = z.infer<typeof SetWebPushSubjectInputSchema>;

export const WebPushMutationResultSchema = z.object({ success: z.literal(true) }).strict();
export type WebPushMutationResult = z.infer<typeof WebPushMutationResultSchema>;

export const DisableWebPushInputSchema = z.object({}).strict();
export type DisableWebPushInput = z.infer<typeof DisableWebPushInputSchema>;

const FCM_SERVICE_ACCOUNT_VALIDATION_MESSAGE = "FCM service account is invalid";
const FCM_OAUTH_CLIENT_VALIDATION_MESSAGE = "FCM OAuth client is invalid";

const boundedSecretString = (maximum: number, message: string) =>
    z.string({ error: message }).min(1, message).max(maximum, message);

export const SetFcmServiceAccountInputSchema = z
    .object({
        projectId: boundedSecretString(256, FCM_SERVICE_ACCOUNT_VALIDATION_MESSAGE),
        clientEmail: boundedSecretString(512, FCM_SERVICE_ACCOUNT_VALIDATION_MESSAGE),
        privateKey: boundedSecretString(32_768, FCM_SERVICE_ACCOUNT_VALIDATION_MESSAGE)
    })
    .strict();
export type SetFcmServiceAccountInput = z.infer<typeof SetFcmServiceAccountInputSchema>;

export const SetFcmServiceAccountResultSchema = z
    .object({
        success: z.literal(true),
        projectId: z.string().min(1).max(256),
        clientEmail: z.string().min(1).max(512)
    })
    .strict();
export type SetFcmServiceAccountResult = z.infer<typeof SetFcmServiceAccountResultSchema>;

export const ClearFcmServiceAccountInputSchema = z.object({}).strict();
export const FcmMutationResultSchema = z.object({ success: z.literal(true) }).strict();
export type FcmMutationResult = z.infer<typeof FcmMutationResultSchema>;

const optionalTrimmedCredential = (maximum: number) =>
    z
        .string({ error: FCM_OAUTH_CLIENT_VALIDATION_MESSAGE })
        .max(maximum, FCM_OAUTH_CLIENT_VALIDATION_MESSAGE)
        .transform(value => value.trim() || undefined)
        .optional();

const FcmOAuthClientIdSchema = z
    .string({ error: FCM_OAUTH_CLIENT_VALIDATION_MESSAGE })
    .max(2_048, FCM_OAUTH_CLIENT_VALIDATION_MESSAGE)
    .transform(value => value.trim() || undefined)
    .refine(
        value => value === undefined || (value.length <= 1_024 && /^[A-Za-z0-9._-]+$/.test(value)),
        FCM_OAUTH_CLIENT_VALIDATION_MESSAGE
    )
    .optional();

export const SetFcmOAuthClientInputSchema = z
    .object({
        clientId: FcmOAuthClientIdSchema,
        clientSecret: optionalTrimmedCredential(4_096)
    })
    .strict();
export type SetFcmOAuthClientInput = z.infer<typeof SetFcmOAuthClientInputSchema>;

export const SetFcmOAuthClientResultSchema = z.object({ success: z.literal(true), configured: z.boolean() }).strict();
export type SetFcmOAuthClientResult = z.infer<typeof SetFcmOAuthClientResultSchema>;

export const StartFirebaseSetupInputSchema = z.object({}).strict();

export const FirebaseConsentUrlSchema = z
    .string()
    .min(1)
    .max(2_048)
    .refine(isGoogleFirebaseConsentUrl, "Firebase consent URL is invalid");

export const StartFirebaseSetupResultSchema = z.discriminatedUnion("success", [
    z.object({ success: z.literal(true), url: FirebaseConsentUrlSchema }).strict(),
    z
        .object({
            success: z.literal(false),
            message: z.enum([FIREBASE_SETUP_MISSING_CLIENT_MESSAGE, FIREBASE_SETUP_START_FAILED_MESSAGE])
        })
        .strict()
]);
export type StartFirebaseSetupResult = z.infer<typeof StartFirebaseSetupResultSchema>;

const FirebaseSetupErrorSchema = z.enum(FIREBASE_SETUP_ERROR_MESSAGES);
export const FirebaseSetupStateSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("idle") }).strict(),
    z.object({ status: z.literal("awaiting-consent") }).strict(),
    z.object({ status: z.literal("provisioning"), step: z.string().min(1).max(512) }).strict(),
    z.object({ status: z.literal("completed"), projectId: z.string().min(1).max(256) }).strict(),
    z.object({ status: z.literal("error"), error: FirebaseSetupErrorSchema }).strict()
]);
export type FirebaseSetupState = z.infer<typeof FirebaseSetupStateSchema>;

const GloballyPublicIpv4Schema = z.string().refine(isCanonicalGloballyPublicIpv4, "public IPv4 address is invalid");

export const PublicIpResultSchema = z.object({ ip: GloballyPublicIpv4Schema.nullable() }).strict();
export type PublicIpResult = z.infer<typeof PublicIpResultSchema>;

export const SyncCloudflareDdnsInputSchema = z.object({}).strict();
export type SyncCloudflareDdnsInput = z.infer<typeof SyncCloudflareDdnsInputSchema>;

const CloudflareDdnsMessageSchema = z.string().min(1).max(2_048);
const CloudflareDdnsRecordSchema = z.string().min(1).max(253);

export const CloudflareDdnsSyncResultSchema = z.union([
    z.object({ ok: z.literal(false), changed: z.literal(false), message: CloudflareDdnsMessageSchema }).strict(),
    z.object({ ok: z.literal(false), changed: z.literal(true), message: CloudflareDdnsMessageSchema }).strict(),
    z.object({ ok: z.literal(true), changed: z.literal(false), message: CloudflareDdnsMessageSchema }).strict(),
    z
        .object({
            ok: z.literal(true),
            changed: z.literal(false),
            ip: GloballyPublicIpv4Schema,
            record: CloudflareDdnsRecordSchema,
            message: CloudflareDdnsMessageSchema
        })
        .strict(),
    z
        .object({
            ok: z.literal(true),
            changed: z.literal(true),
            ip: GloballyPublicIpv4Schema,
            previous: z.string().max(45).optional(),
            record: CloudflareDdnsRecordSchema,
            message: CloudflareDdnsMessageSchema
        })
        .strict()
]);
export type CloudflareDdnsSyncResult = z.infer<typeof CloudflareDdnsSyncResultSchema>;

export const ActivateLanInputSchema = z.object({}).strict();
export type ActivateLanInput = z.infer<typeof ActivateLanInputSchema>;

export const ActivateLanResultSchema = z
    .object({
        success: z.literal(true),
        serverAddress: z.string().refine(isCanonicalLanServerAddress, "LAN server address is invalid"),
        proxyService: z.literal("lan-url"),
        tunnelProvider: z.literal("none"),
        restartRequired: z.literal(true)
    })
    .strict();
export type ActivateLanResult = z.infer<typeof ActivateLanResultSchema>;

export const StartZrokInputSchema = z.object({}).strict();
export type StartZrokInput = z.infer<typeof StartZrokInputSchema>;

export const ZrokStartReadinessSchema = z.enum([
    "disabled",
    "unavailable",
    "ready",
    "timed_out",
    "exited",
    "error",
    "stopped"
]);
export type ZrokStartReadiness = z.infer<typeof ZrokStartReadinessSchema>;

const ZrokPublicUrlSchema = z
    .string()
    .min(1)
    .max(2_048)
    .refine(isCredentialFreeHttpsUrl, "Zrok public URL must be credential-free HTTPS");

export const ZrokStartResultSchema = z
    .object({
        running: z.boolean(),
        url: ZrokPublicUrlSchema.nullable(),
        available: z.boolean(),
        readiness: ZrokStartReadinessSchema
    })
    .strict()
    .superRefine((result, context) => {
        const require = (condition: boolean, path: "running" | "url", message: string): void => {
            if (!condition) context.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
        };
        if (result.readiness === "ready") {
            require(result.running, "running", "a ready Zrok share must be running");
            require(result.url !== null, "url", "a ready Zrok share must have a public URL");
            return;
        }
        if (["disabled", "unavailable", "timed_out", "exited", "stopped"].includes(result.readiness)) {
            require(!result.running, "running", "an inactive Zrok outcome cannot be running");
            require(result.url === null, "url", "an inactive Zrok outcome cannot have a public URL");
            return;
        }
        if (!result.running) {
            require(result.url === null, "url", "a stopped Zrok process cannot retain a public URL");
        }
    });
export type ZrokStartResult = z.infer<typeof ZrokStartResultSchema>;

export const ContactSchema = z
    .object({
        id: z.string().min(1),
        displayName: z.string(),
        firstName: z.string().nullable(),
        lastName: z.string().nullable(),
        phoneNumbers: z.array(z.string()),
        emails: z.array(z.string()),
        hasAvatar: z.boolean(),
        avatarEtag: z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .nullable()
    })
    .strict();
export type Contact = z.infer<typeof ContactSchema>;

export const ContactsResultSchema = z.object({ contacts: z.array(ContactSchema) }).strict();
export type ContactsResult = z.infer<typeof ContactsResultSchema>;

export const QueryContactsInputSchema = z.object({ addresses: z.array(z.string().min(1)).min(1) }).strict();
export type QueryContactsInput = z.infer<typeof QueryContactsInputSchema>;

export const ContactPermissionStatusSchema = z.enum(["authorized", "denied", "restricted", "not determined"]);
export type ContactPermissionStatus = z.infer<typeof ContactPermissionStatusSchema>;

export const ContactPermissionResultSchema = z.object({ status: ContactPermissionStatusSchema }).strict();
export type ContactPermissionResult = z.infer<typeof ContactPermissionResultSchema>;

const RuntimeStatusNameSchema = z.string().min(1).max(128);

export const PermissionStatusSchema = z
    .object({
        name: RuntimeStatusNameSchema,
        pass: z.boolean()
    })
    .strict();
export type PermissionStatus = z.infer<typeof PermissionStatusSchema>;

export const PermissionsResultSchema = z.array(PermissionStatusSchema).max(32);
export type PermissionsResult = z.infer<typeof PermissionsResultSchema>;

export const PrivateApiRequirementSchema = PermissionStatusSchema.extend({
    solution: z.string().min(1).max(2_048)
}).strict();
export type PrivateApiRequirement = z.infer<typeof PrivateApiRequirementSchema>;

export const PrivateApiRequirementsResultSchema = z.array(PrivateApiRequirementSchema).max(32);
export type PrivateApiRequirementsResult = z.infer<typeof PrivateApiRequirementsResultSchema>;

const TrustedHelperUnavailableReasonSchema = z.literal("trusted_helper_unavailable").nullable();
export const MessagesHelperStatusSchema = z
    .object({
        state: z.enum(["unavailable", "not_listening", "waiting_for_authentication", "authenticated"])
    })
    .strict();
export type MessagesHelperStatus = z.infer<typeof MessagesHelperStatusSchema>;

export const PrivateApiStatusSchema = z
    .object({
        available: z.boolean(),
        connected: z.boolean(),
        enabled: z.boolean(),
        unavailable_reason: TrustedHelperUnavailableReasonSchema,
        ft_available: z.boolean(),
        ft_connected: z.boolean(),
        ft_enabled: z.boolean(),
        ft_unavailable_reason: TrustedHelperUnavailableReasonSchema,
        // Older daemons omit this independently admitted Messages transport status. Omission
        // means unknown, not unavailable; the legacy booleans above never describe this helper.
        messages_helper: MessagesHelperStatusSchema.optional()
    })
    .strict()
    .superRefine((status, context) => {
        for (const target of [
            {
                available: status.available,
                connected: status.connected,
                reason: status.unavailable_reason,
                path: "unavailable_reason"
            },
            {
                available: status.ft_available,
                connected: status.ft_connected,
                reason: status.ft_unavailable_reason,
                path: "ft_unavailable_reason"
            }
        ] as const) {
            if (target.connected && !target.available) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [target.path],
                    message: "a connected helper must be available"
                });
            }
            if ((target.reason === null) !== target.available) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [target.path],
                    message: "availability and unavailable reason must agree"
                });
            }
        }
    });
export type PrivateApiStatus = z.infer<typeof PrivateApiStatusSchema>;

export const ReinjectHelperInputSchema = z.object({}).strict();
export type ReinjectHelperInput = z.infer<typeof ReinjectHelperInputSchema>;

export const HelperTargetSchema = z.enum(["Messages", "FaceTime"]);
export type HelperTarget = z.infer<typeof HelperTargetSchema>;

const HelperTargetListSchema = z
    .array(HelperTargetSchema)
    .max(2)
    .refine(targets => new Set(targets).size === targets.length, "helper targets must be unique");

export const ReinjectHelperResultSchema = z
    .discriminatedUnion("success", [
        z
            .object({
                success: z.literal(true),
                injected: HelperTargetListSchema,
                skipped: HelperTargetListSchema,
                unavailable_reason: z.null()
            })
            .strict(),
        z
            .object({
                success: z.literal(false),
                injected: z.tuple([]),
                skipped: z.tuple([]),
                unavailable_reason: z.literal("trusted_helper_unavailable")
            })
            .strict()
    ])
    .superRefine((result, context) => {
        if (!result.success) return;
        const injected = new Set(result.injected);
        if (result.skipped.some(target => injected.has(target))) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["skipped"],
                message: "injected and skipped helper targets must be disjoint"
            });
        }
    });
export type ReinjectHelperResult = z.infer<typeof ReinjectHelperResultSchema>;

export const TlsModeSchema = z.enum(["self-signed", "letsencrypt", "custom"]);
export type TlsMode = z.infer<typeof TlsModeSchema>;

const TlsCertificateExpirySchema = z
    .string()
    .length(24)
    .datetime()
    .refine(value => {
        try {
            return new Date(value).toISOString() === value;
        } catch {
            return false;
        }
    }, "certificate expiry must be a canonical ISO timestamp");

export const TlsCertificateSummarySchema = z
    .object({
        domain: z.string().max(2_048).nullable(),
        certExpiry: TlsCertificateExpirySchema.nullable(),
        issuer: z.string().max(8_192).nullable(),
        subjectAltName: z.string().max(32_768).nullable()
    })
    .strict();
export type TlsCertificateSummary = z.infer<typeof TlsCertificateSummarySchema>;

export const TlsRuntimeStatusSchema = z
    .object({
        configuredEnabled: z.boolean(),
        configuredPort: z.number().int().min(1).max(65_535),
        configuredMode: TlsModeSchema,
        configuredCertificateSource: TlsModeSchema,
        serving: z.boolean(),
        boundPort: z.number().int().min(1).max(65_535).nullable(),
        effectiveCertificateSource: TlsModeSchema.nullable(),
        certificate: TlsCertificateSummarySchema.nullable(),
        fallback: z.boolean(),
        degraded: z.boolean(),
        restartRequired: z.boolean()
    })
    .strict()
    .superRefine((status, context) => {
        const liveFields = [
            status.boundPort !== null,
            status.effectiveCertificateSource !== null,
            status.certificate !== null
        ];
        if ((status.serving && !liveFields.every(Boolean)) || (!status.serving && liveFields.some(Boolean))) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["serving"],
                message: "serving status and active listener fields must agree"
            });
        }
        if (!status.serving && status.fallback) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["fallback"],
                message: "a fallback certificate requires a serving listener"
            });
        }
        if (status.fallback && status.effectiveCertificateSource !== "self-signed") {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["effectiveCertificateSource"],
                message: "fallback material must be self-signed"
            });
        }
        if (status.fallback && !status.degraded) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["degraded"],
                message: "fallback material is a degraded recovery state"
            });
        }
        if (
            status.configuredCertificateSource !== status.configuredMode &&
            status.configuredCertificateSource !== "custom"
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["configuredCertificateSource"],
                message: "only complete custom certificate paths may override the configured mode"
            });
        }
        if (status.configuredEnabled !== status.serving && !status.restartRequired) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["restartRequired"],
                message: "configured and effective listener enablement differ"
            });
        }
        if (status.serving && status.boundPort !== status.configuredPort && !status.restartRequired) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["restartRequired"],
                message: "configured and bound listener ports differ"
            });
        }
        if (
            status.serving &&
            status.effectiveCertificateSource !== status.configuredCertificateSource &&
            !status.restartRequired
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["restartRequired"],
                message: "configured and effective certificate sources differ"
            });
        }
    });
export type TlsRuntimeStatus = z.infer<typeof TlsRuntimeStatusSchema>;

export const IssueLetsEncryptInputSchema = z
    .object({
        email: z.string().trim().min(1).max(320),
        domain: z.string().trim().min(1).max(253),
        staging: z.boolean()
    })
    .strict();
export type IssueLetsEncryptInput = z.infer<typeof IssueLetsEncryptInputSchema>;

export const IssueLetsEncryptResultSchema = z
    .object({
        success: z.literal(true),
        certExpiry: TlsCertificateExpirySchema,
        status: TlsRuntimeStatusSchema
    })
    .strict();
export type IssueLetsEncryptResult = z.infer<typeof IssueLetsEncryptResultSchema>;

export const FindMyKeyStatusSchema = z
    .object({
        present: z.boolean(),
        valid: z.boolean()
    })
    .strict()
    .superRefine((status, context) => {
        if (status.valid && !status.present) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["valid"],
                message: "a valid Find My key must be present"
            });
        }
    });
export type FindMyKeyStatus = z.infer<typeof FindMyKeyStatusSchema>;

export const FindMyKeysStatusSchema = z
    .object({
        LocalStorage: FindMyKeyStatusSchema,
        FMIP: FindMyKeyStatusSchema,
        FMF: FindMyKeyStatusSchema
    })
    .strict();
export type FindMyKeysStatus = z.infer<typeof FindMyKeysStatusSchema>;

export const ImportFindMyKeysInputSchema = z
    .object({
        sourceDir: z.string().refine(isBoundedAbsoluteFindMyImportPath, {
            message: "sourceDir must be a bounded absolute POSIX path"
        })
    })
    .strict();
export type ImportFindMyKeysInput = z.infer<typeof ImportFindMyKeysInputSchema>;

export const FindMyKeyImportResultSchema = z.enum(["imported", "invalid", "missing"]);
export type FindMyKeyImportResult = z.infer<typeof FindMyKeyImportResultSchema>;

export const ImportFindMyKeysResultSchema = z
    .object({
        LocalStorage: FindMyKeyImportResultSchema,
        FMIP: FindMyKeyImportResultSchema,
        FMF: FindMyKeyImportResultSchema
    })
    .strict();
export type ImportFindMyKeysResult = z.infer<typeof ImportFindMyKeysResultSchema>;

export const RcsStatusInputSchema = z.object({}).strict();
export type RcsStatusInput = z.infer<typeof RcsStatusInputSchema>;

const RcsStatusUnavailableSchema = z
    .object({
        available: z.literal(false),
        enabled: z.boolean(),
        running: z.literal(false),
        paired: z.literal(false),
        connected: z.literal(false),
        state: z.literal("unavailable")
    })
    .strict();

const RcsStatusDisabledSchema = z
    .object({
        available: z.literal(true),
        enabled: z.literal(false),
        running: z.literal(false),
        paired: z.literal(false),
        connected: z.literal(false),
        state: z.literal("disabled")
    })
    .strict();

const RcsStatusStartingSchema = z
    .object({
        available: z.literal(true),
        enabled: z.literal(true),
        running: z.literal(false),
        paired: z.literal(false),
        connected: z.literal(false),
        state: z.literal("starting")
    })
    .strict();

const RcsStatusLaunchFailedSchema = z
    .object({
        available: z.literal(true),
        enabled: z.literal(true),
        running: z.literal(false),
        paired: z.literal(false),
        connected: z.literal(false),
        state: z.literal("failed"),
        error: z.literal(RCS_STATUS_LAUNCH_FAILED_MESSAGE)
    })
    .strict();

const RcsStatusRunningSchema = z
    .object({
        available: z.literal(true),
        enabled: z.literal(true),
        running: z.literal(true),
        paired: z.boolean(),
        connected: z.boolean(),
        state: z.enum(RCS_SIDECAR_STATES),
        phoneID: z.string().refine(isBoundedRcsPhoneId, "phoneID must be a bounded opaque identifier"),
        lastPhoneResponse: z
            .string()
            .refine(isRcsLastPhoneResponse, "lastPhoneResponse must be empty or a bounded offset-aware timestamp"),
        phoneResponding: z.boolean(),
        browserActive: z.boolean()
    })
    .strict()
    .superRefine((status, context) => {
        if (status.connected && !status.paired) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["paired"],
                message: "a connected RCS bridge must be paired"
            });
        }
        if (status.connected && status.phoneID === "") {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["phoneID"],
                message: "a connected RCS bridge must identify its phone"
            });
        }
    });

const RcsStatusUnreachableSchema = z
    .object({
        available: z.literal(true),
        enabled: z.literal(true),
        running: z.literal(true),
        paired: z.literal(false),
        connected: z.literal(false),
        state: z.literal("unreachable"),
        error: z.literal(RCS_STATUS_UNREACHABLE_MESSAGE)
    })
    .strict();

export const RcsStatusResultSchema = z.union([
    RcsStatusUnavailableSchema,
    RcsStatusDisabledSchema,
    RcsStatusStartingSchema,
    RcsStatusLaunchFailedSchema,
    RcsStatusRunningSchema,
    RcsStatusUnreachableSchema
]);
export type RcsStatusResult = z.infer<typeof RcsStatusResultSchema>;

export const RcsPairStatusInputSchema = z.object({}).strict();
export type RcsPairStatusInput = z.infer<typeof RcsPairStatusInputSchema>;

const RcsPairStateOnlySchema = z.object({ state: z.enum(["idle", "awaiting_cookies", "pairing", "paired"]) }).strict();
const RcsPairAwaitingEmojiSchema = z
    .object({
        state: z.literal("awaiting_emoji"),
        emoji: z.string().refine(isRcsPairingEmoji, "emoji must be one short emoji-shaped grapheme")
    })
    .strict();
const RcsPairFailedSchema = z
    .object({
        state: z.literal("failed"),
        error: z.literal(RCS_PAIRING_FAILURE_MESSAGE)
    })
    .strict();
const RcsPairDisabledSchema = z.object({ state: z.literal("disabled") }).strict();
const RcsPairUnreachableSchema = z
    .object({
        state: z.literal("unreachable"),
        error: z.literal(RCS_STATUS_UNREACHABLE_MESSAGE)
    })
    .strict();

export const RcsPairStatusResultSchema = z.union([
    RcsPairStateOnlySchema,
    RcsPairAwaitingEmojiSchema,
    RcsPairFailedSchema,
    RcsPairDisabledSchema,
    RcsPairUnreachableSchema
]);
export type RcsPairStatusResult = z.infer<typeof RcsPairStatusResultSchema>;

export const RcsPairStartInputSchema = z
    .object({
        cookies: z
            .string()
            .min(1)
            .max(RCS_REAUTH_COOKIES_MAX_LENGTH)
            .refine(value => value.trim().length > 0, "cookies must contain a non-whitespace character")
    })
    .strict();
export type RcsPairStartInput = z.infer<typeof RcsPairStartInputSchema>;

const RcsPairStartStateOnlySchema = z
    .object({
        started: z.literal(true),
        state: z.enum(["idle", "awaiting_cookies", "pairing", "paired"])
    })
    .strict();
const RcsPairStartAwaitingEmojiSchema = z
    .object({
        started: z.literal(true),
        state: z.literal("awaiting_emoji"),
        emoji: z.string().refine(isRcsPairingEmoji, "emoji must be one short emoji-shaped grapheme")
    })
    .strict();
const RcsPairStartFailedSchema = z
    .object({
        started: z.literal(true),
        state: z.literal("failed"),
        error: z.literal(RCS_PAIRING_FAILURE_MESSAGE)
    })
    .strict();

export const RcsPairStartResultSchema = z.union([
    RcsPairStartStateOnlySchema,
    RcsPairStartAwaitingEmojiSchema,
    RcsPairStartFailedSchema
]);
export type RcsPairStartResult = z.infer<typeof RcsPairStartResultSchema>;

export const RcsUnpairInputSchema = z.object({}).strict();
export type RcsUnpairInput = z.infer<typeof RcsUnpairInputSchema>;

export const RcsUnpairResultSchema = z
    .object({
        unpaired: z.literal(true),
        quiesced: z.literal(true),
        resumed: z.boolean(),
        localDataCleared: z.boolean(),
        databaseCleared: z.boolean(),
        mediaCleared: z.boolean()
    })
    .strict()
    .refine(
        value => value.localDataCleared === (value.databaseCleared && value.mediaCleared),
        "localDataCleared must match the database and media cleanup results"
    );
export type RcsUnpairResult = z.infer<typeof RcsUnpairResultSchema>;

const MessageBackupIdSchema = z
    .string()
    .min(1)
    .max(MESSAGE_BACKUP_ID_MAX_LENGTH)
    .refine(value => value.trim().length > 0, "Message Backup id must not be blank");
const MessageBackupRootSchema = z
    .string()
    .min(1)
    .max(MESSAGE_BACKUP_STRING_MAX_LENGTH)
    .refine(value => value.trim().length > 0, "Message Backup root must not be blank");
const MessageBackupStringSchema = z.string().max(MESSAGE_BACKUP_STRING_MAX_LENGTH);
const MessageBackupTimestampSchema = z.number().int().nonnegative().max(MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX);

export const MessageBackupEmptyInputSchema = z.object({}).strict();
export type MessageBackupEmptyInput = z.infer<typeof MessageBackupEmptyInputSchema>;

export const MessageBackupRunSchema = z
    .object({
        id: MessageBackupIdSchema,
        trigger: z.enum(["manual", "scheduled"]),
        status: z.enum(["running", "success", "failed"]),
        startedAt: MessageBackupTimestampSchema,
        finishedAt: MessageBackupTimestampSchema.optional(),
        error: MessageBackupStringSchema.optional(),
        chatsExported: NonNegativeSafeIntegerSchema.optional(),
        attachmentsCopied: NonNegativeSafeIntegerSchema.optional(),
        bytesCopied: NonNegativeSafeIntegerSchema.optional(),
        snapshotName: MessageBackupStringSchema.optional()
    })
    .strict();
export type MessageBackupRun = z.infer<typeof MessageBackupRunSchema>;

export const RunMessageBackupNowResultSchema = z
    .object({
        started: z.boolean(),
        alreadyRunning: z.boolean(),
        busy: z.enum(["backup", "connection-test"]).optional(),
        runId: MessageBackupIdSchema.optional()
    })
    .strict()
    .superRefine((result, context) => {
        if (result.started && (result.alreadyRunning || result.busy !== undefined)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["started"],
                message: "a started backup cannot also be busy or already running"
            });
        }
        if (result.busy === "connection-test" && (result.alreadyRunning || result.runId !== undefined)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["busy"],
                message: "a connection test does not own a backup run"
            });
        }
        if (!result.started && !result.alreadyRunning && result.busy === undefined && result.runId !== undefined) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["runId"],
                message: "an idle result cannot identify a backup run"
            });
        }
    });
export type RunMessageBackupNowResult = z.infer<typeof RunMessageBackupNowResultSchema>;

export const MessageBackupStatusResultSchema = z
    .object({
        running: z.boolean(),
        testing: z.boolean(),
        runId: MessageBackupIdSchema.nullable(),
        nextDueAt: MessageBackupTimestampSchema.nullable(),
        runs: z.array(MessageBackupRunSchema).max(MESSAGE_BACKUP_STATUS_RUNS_MAX_LENGTH)
    })
    .strict()
    .superRefine((status, context) => {
        if (status.running && status.testing) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["testing"],
                message: "a backup run and connection test cannot be active together"
            });
        }
        if (!status.running && status.runId !== null) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["runId"],
                message: "an inactive backup cannot retain a run id"
            });
        }
    });
export type MessageBackupStatusResult = z.infer<typeof MessageBackupStatusResultSchema>;

export const TestMessageBackupConnectionResultSchema = z
    .object({
        ok: z.literal(true),
        root: MessageBackupRootSchema
    })
    .strict();
export type TestMessageBackupConnectionResult = z.infer<typeof TestMessageBackupConnectionResultSchema>;

export const WebhookIdSchema = z
    .string()
    .min(1)
    .max(256)
    .refine(isWebhookDeletionId, "id must be a path-safe webhook identifier");
export const WebhookUnixMillisecondsSchema = UnixTimeMillisecondsSchema;
export const WebhookEventsSchema = z.array(z.string().min(1).max(128)).max(64);
export const WebhookSecretSchema = z.string().min(1).max(4_096);
export const WebhookUrlSchema = z
    .string()
    .min(1)
    .max(2_048)
    .refine(isPublicHttpsUrl, "webhook URL must be a public HTTPS target");
export const LegacyWebhookUrlSchema = z
    .string()
    .min(1)
    .max(2_048)
    .refine(value => {
        try {
            new URL(value);
            return true;
        } catch {
            return false;
        }
    }, "webhook URL must be absolute");

/** Public webhook shape. Signing secrets never cross this boundary. */
export const WebhookResultSchema = z
    .object({
        id: WebhookIdSchema,
        url: LegacyWebhookUrlSchema,
        events: WebhookEventsSchema,
        createdAt: WebhookUnixMillisecondsSchema,
        lastUsedAt: WebhookUnixMillisecondsSchema.nullable(),
        secretConfigured: z.boolean()
    })
    .strict();
export type WebhookResult = z.infer<typeof WebhookResultSchema>;

export const ListWebhooksInputSchema = z.object({}).strict();
export type ListWebhooksInput = z.infer<typeof ListWebhooksInputSchema>;
export const ListWebhooksResultSchema = z.object({ webhooks: z.array(WebhookResultSchema) }).strict();
export type ListWebhooksResult = z.infer<typeof ListWebhooksResultSchema>;

export const CreateWebhookInputSchema = z
    .object({
        url: WebhookUrlSchema,
        events: WebhookEventsSchema.optional(),
        secret: WebhookSecretSchema.optional()
    })
    .strict();
export type CreateWebhookInput = z.infer<typeof CreateWebhookInputSchema>;

export const UpdateWebhookInputSchema = z
    .object({
        id: WebhookIdSchema,
        url: WebhookUrlSchema.optional(),
        events: WebhookEventsSchema.optional(),
        /** Omit to retain the current secret; null clears it. */
        secret: WebhookSecretSchema.nullable().optional()
    })
    .strict()
    .refine(input => input.url !== undefined || input.events !== undefined || input.secret !== undefined, {
        message: "at least one webhook field is required"
    });
export type UpdateWebhookInput = z.infer<typeof UpdateWebhookInputSchema>;

export const DeleteWebhookInputSchema = z
    .object({
        id: z.string().min(1).max(256).refine(isWebhookDeletionId, "id must be a path-safe webhook identifier")
    })
    .strict();
export type DeleteWebhookInput = z.infer<typeof DeleteWebhookInputSchema>;

export const DeleteWebhookResultSchema = z.object({ removed: z.literal(true) }).strict();
export type DeleteWebhookResult = z.infer<typeof DeleteWebhookResultSchema>;

/**
 * Existing `get-chats` input. Unknown hydration tokens remain forward-compatible and unknown
 * top-level keys keep Zod's established strip behavior; changing either would break legacy clients.
 */
export const QueryChatsInputSchema = z
    .object({
        with: z.array(z.string()).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
    })
    .refine(
        input => input.limit === undefined || (input.offset ?? 0) <= Number.MAX_SAFE_INTEGER - input.limit,
        "offset plus limit must be a safe integer"
    );
export type QueryChatsInput = z.infer<typeof QueryChatsInputSchema>;

const QueryChatsHandleSchema = z
    .object({
        address: z.string(),
        country: z.string().nullable(),
        uncanonicalizedId: z.string().nullable(),
        service: z.string().nullable()
    })
    .strict();

const QueryChatsRcsProviderEpochSchema = z
    .string()
    .regex(/^gpe1_[A-Za-z0-9_-]{43}$/u)
    .refine(isCanonicalRcsProviderEpoch, "must be a canonical RCS provider epoch");

const QueryChatsAttachmentSchema = z
    .object({
        guid: z.string(),
        providerEpoch: QueryChatsRcsProviderEpochSchema.optional(),
        uti: z.string().nullable(),
        mimeType: z.string().nullable(),
        transferName: z.string().nullable(),
        totalBytes: z.number().finite().nullable(),
        isSticker: z.boolean(),
        hideAttachment: z.boolean(),
        height: z.number().finite().nullable(),
        width: z.number().finite().nullable(),
        emojiImageContentIdentifier: z.string().optional(),
        emojiImageShortDescription: z.string().optional()
    })
    .strict();

const QueryChatsNullableFiniteNumberSchema = z.number().finite().nullable();
// The UTF-8 round-trip checks below need the decoder to keep a leading U+FEFF (byte order mark).
// A default TextDecoder drops it, so valid text starting with one would fail its whole page.
const UTF8_ROUND_TRIP_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const QueryChatsBoundedUtf8StringSchema = (maxBytes: number) =>
    z.string().refine(value => {
        const encoded = new TextEncoder().encode(value);
        return encoded.byteLength <= maxBytes && UTF8_ROUND_TRIP_DECODER.decode(encoded) === value;
    }, `must be well-formed UTF-8 up to ${maxBytes} bytes`);
const QueryChatsMessageRevisionSchema = z
    .object({
        date: QueryChatsNullableFiniteNumberSchema,
        text: QueryChatsBoundedUtf8StringSchema(MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES).nullable()
    })
    .strict();
const QueryChatsMessageSummaryInfoSchema = z
    .object({
        editedParts: z
            .record(
                z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX),
                z.array(QueryChatsMessageRevisionSchema).min(1).max(MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART)
            )
            .refine(
                value =>
                    Object.keys(value).length <= MESSAGE_PART_TOPOLOGY_MAX_PARTS &&
                    Object.values(value).reduce((total, revisions) => total + revisions.length, 0) <=
                        MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
                "edited part history exceeds aggregate bounds"
            )
            .optional(),
        retractedParts: z
            .array(z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX))
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(values => new Set(values).size === values.length, "retracted part indexes must be unique")
            .refine(
                values => values.every((value, position) => position === 0 || value > values[position - 1]!),
                "retracted part indexes must be strictly increasing"
            )
            .optional()
    })
    .strict();
const QueryChatsUrlPreviewSchema = z
    .object({
        url: z.string().nullable(),
        originalUrl: z.string().nullable(),
        title: z.string().nullable(),
        summary: z.string().nullable(),
        siteName: z.string().nullable(),
        itemType: z.string().nullable(),
        imageUrl: z.string().nullable(),
        iconUrl: z.string().nullable(),
        videoUrl: z.string().nullable()
    })
    .strict();
const QueryChatsPayloadDataSchema = z.object({ urlData: z.array(QueryChatsUrlPreviewSchema) }).strict();
const QueryChatsAttachmentGuidSchema = z
    .string()
    .min(1)
    .refine(value => {
        const encoded = new TextEncoder().encode(value);
        return (
            encoded.byteLength <= MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES &&
            UTF8_ROUND_TRIP_DECODER.decode(encoded) === value
        );
    }, `attachment GUID must be well-formed UTF-8 up to ${MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES} bytes`);
const QueryChatsMessagePartTopologySchema = z
    .object({
        complete: z.boolean(),
        originalPartIndexes: z
            .array(z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX))
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(values => new Set(values).size === values.length),
        currentParts: z
            .array(
                z
                    .object({
                        index: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX),
                        kind: z.enum(["text", "attachment", "unknown"]),
                        attachmentGuids: z
                            .array(QueryChatsAttachmentGuidSchema)
                            .max(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP)
                            .refine(values => new Set(values).size === values.length)
                            .optional()
                    })
                    .strict()
            )
            .max(MESSAGE_PART_TOPOLOGY_MAX_PARTS)
            .refine(parts => new Set(parts.map(part => part.index)).size === parts.length),
        attachmentOwnership: z
            .array(
                z
                    .object({
                        attachmentGuid: QueryChatsAttachmentGuidSchema,
                        partIndex: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX)
                    })
                    .strict()
            )
            .max(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP)
            .refine(owners => new Set(owners.map(owner => owner.attachmentGuid)).size === owners.length)
    })
    .strict()
    .superRefine((topology, ctx) => {
        const totalCurrentAttachmentGuids = topology.currentParts.reduce(
            (total, part) => total + (part.attachmentGuids?.length ?? 0),
            0
        );
        if (totalCurrentAttachmentGuids > MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP) {
            ctx.addIssue({
                code: "custom",
                path: ["currentParts"],
                message: "aggregate current attachment GUIDs exceed ownership bounds"
            });
        }
        if (!topology.complete) return;

        const original = new Set(topology.originalPartIndexes);
        const owners = new Map(topology.attachmentOwnership.map(owner => [owner.attachmentGuid, owner.partIndex]));
        if (
            topology.originalPartIndexes.length === 0 ||
            topology.originalPartIndexes.some(
                (index, position) => position > 0 && index <= topology.originalPartIndexes[position - 1]!
            )
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["originalPartIndexes"],
                message: "complete original part indexes must be nonempty and strictly increasing"
            });
        }
        for (const [position, part] of topology.currentParts.entries()) {
            if (!original.has(part.index) || part.kind === "unknown") {
                ctx.addIssue({
                    code: "custom",
                    path: ["currentParts", position],
                    message: "complete current parts must be known members of the original set"
                });
            }
            if (
                (part.kind === "attachment" && (!part.attachmentGuids || part.attachmentGuids.length === 0)) ||
                (part.kind !== "attachment" && part.attachmentGuids !== undefined)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["currentParts", position, "attachmentGuids"],
                    message: "complete attachment GUIDs must be present exactly on attachment parts"
                });
            }
            for (const guid of part.attachmentGuids ?? []) {
                if (owners.get(guid) !== part.index) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["currentParts", position, "attachmentGuids"],
                        message: "complete current attachment GUIDs must have the same proven owner"
                    });
                }
            }
        }
        for (const [position, owner] of topology.attachmentOwnership.entries()) {
            if (!original.has(owner.partIndex)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["attachmentOwnership", position, "partIndex"],
                    message: "complete attachment owners must be original parts"
                });
            }
        }
    });
/** Strict shared validator for the four-style projection emitted by every message read path. */
export const MessageAttributedBodySchema = z
    .tuple([
        z
            .object({
                string: z
                    .string()
                    .min(1)
                    .max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES)
                    .refine(value => {
                        const encoded = new TextEncoder().encode(value);
                        return (
                            encoded.byteLength <= MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES &&
                            UTF8_ROUND_TRIP_DECODER.decode(encoded) === value &&
                            !value.includes("\uFFFC")
                        );
                    }, "formatted text must be bounded valid UTF-8 without attachment placeholders"),
                runs: z
                    .array(
                        z
                            .object({
                                range: z.tuple([
                                    z.number().int().min(0).max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES),
                                    z.number().int().min(1).max(MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES)
                                ]),
                                attributes: z
                                    .object({
                                        __kIMTextBoldAttributeName: z.literal(1).optional(),
                                        __kIMTextItalicAttributeName: z.literal(1).optional(),
                                        __kIMTextUnderlineAttributeName: z.literal(1).optional(),
                                        __kIMTextStrikethroughAttributeName: z.literal(1).optional()
                                    })
                                    .strict()
                            })
                            .strict()
                    )
                    .min(1)
                    .max(MESSAGE_ATTRIBUTED_BODY_MAX_RUNS)
            })
            .strict()
    ])
    .superRefine(([body], ctx) => {
        let cursor = 0;
        let hasFormatting = false;
        for (const [index, run] of body.runs.entries()) {
            const [location, length] = run.range;
            const end = location + length;
            const before = body.string.charCodeAt(end - 1);
            const after = body.string.charCodeAt(end);
            if (
                location !== cursor ||
                end > body.string.length ||
                (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
            ) {
                ctx.addIssue({ code: "custom", path: [0, "runs", index, "range"], message: "invalid UTF-16 range" });
            }
            cursor = end;
            if (Object.values(run.attributes).some(value => value === 1)) hasFormatting = true;
        }
        if (cursor !== body.string.length || !hasFormatting) {
            ctx.addIssue({
                code: "custom",
                path: [0, "runs"],
                message: "formatted runs must cover the body and contain an allowed style"
            });
        }
    });

const QueryChatsRcsTempGuidSchema = z
    .string()
    .min(1)
    .max(RCS_TEMP_GUID_MAX_BYTES)
    .refine(value => {
        const encoded = new TextEncoder().encode(value);
        return encoded.byteLength <= RCS_TEMP_GUID_MAX_BYTES && UTF8_ROUND_TRIP_DECODER.decode(encoded) === value;
    }, `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`);
const QueryChatsLastMessageSchema = z
    .object({
        guid: z.string(),
        providerEpoch: QueryChatsRcsProviderEpochSchema.optional(),
        tempGuid: QueryChatsRcsTempGuidSchema.optional(),
        attemptGuid: z.guid().max(RCS_ATTEMPT_GUID_MAX_CHARS).optional(),
        clientAttemptGeneration: z.number().int().min(1).max(RCS_CLIENT_ATTEMPT_GENERATION_MAX).optional(),
        originalROWID: QueryChatsNullableFiniteNumberSchema,
        text: z.string().nullable(),
        attributedBody: MessageAttributedBodySchema.optional(),
        subject: z.string().nullable(),
        dateCreated: QueryChatsNullableFiniteNumberSchema,
        dateRead: QueryChatsNullableFiniteNumberSchema,
        dateDelivered: QueryChatsNullableFiniteNumberSchema,
        dateEdited: QueryChatsNullableFiniteNumberSchema,
        dateRetracted: QueryChatsNullableFiniteNumberSchema,
        isFromMe: z.boolean(),
        isDelivered: z.boolean(),
        isRead: z.boolean(),
        isSent: z.boolean(),
        wasDeliveredQuietly: z.boolean(),
        didNotifyRecipient: z.boolean(),
        isAudioMessage: z.boolean(),
        itemType: QueryChatsNullableFiniteNumberSchema,
        groupTitle: z.string().nullable(),
        groupActionType: QueryChatsNullableFiniteNumberSchema,
        associatedMessageGuid: z.string().nullable(),
        associatedMessageType: z.string().nullable(),
        associatedMessageEmoji: z.string().nullable(),
        balloonBundleId: z.string().nullable(),
        expressiveSendStyleId: z.string().nullable(),
        threadOriginatorGuid: z.string().nullable(),
        threadOriginatorPart: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).nullable(),
        partCount: QueryChatsNullableFiniteNumberSchema,
        messagePartTopology: QueryChatsMessagePartTopologySchema.optional(),
        messageSummaryInfo: QueryChatsMessageSummaryInfoSchema.optional(),
        isScheduled: z.boolean().optional(),
        payloadData: QueryChatsPayloadDataSchema.optional(),
        attachments: z.array(QueryChatsAttachmentSchema).optional(),
        handle: QueryChatsHandleSchema.nullable().optional()
    })
    .strict()
    .superRefine((message, ctx) => {
        const correlationFieldCount = [message.tempGuid, message.attemptGuid, message.clientAttemptGeneration].filter(
            value => value !== undefined
        ).length;
        if (correlationFieldCount !== 0 && correlationFieldCount !== 3) {
            ctx.addIssue({
                code: "custom",
                path: ["tempGuid"],
                message: "RCS attempt correlation fields must be emitted together"
            });
        } else if (correlationFieldCount === 3 && !message.isFromMe) {
            ctx.addIssue({
                code: "custom",
                path: ["isFromMe"],
                message: "RCS attempt correlation is valid only on an outbound message"
            });
        }

        const retractedParts = message.messageSummaryInfo?.retractedParts ?? [];
        const retractionEvidence = message.dateRetracted !== null || retractedParts.length > 0;
        if (retractionEvidence && message.attributedBody !== undefined) {
            ctx.addIssue({
                code: "custom",
                path: ["attributedBody"],
                message: "retracted attributed body must be omitted"
            });
        }
        const topology = message.messagePartTopology;
        if (!topology) return;
        if (topology.complete) {
            const currentPartIndexes = new Set(topology.currentParts.map(part => part.index));
            const removedPartIndexes = topology.originalPartIndexes.filter(index => !currentPartIndexes.has(index));
            if (
                removedPartIndexes.length !== retractedParts.length ||
                removedPartIndexes.some(index => !retractedParts.includes(index))
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["messagePartTopology", "currentParts"],
                    message: "complete current parts must exactly exclude the summarized retracted parts"
                });
            }

            const currentAttachmentGuids = topology.currentParts.flatMap(part => part.attachmentGuids ?? []);
            const emittedAttachmentGuids = message.attachments?.map(attachment => attachment.guid) ?? [];
            if (
                message.attachments === undefined ||
                new Set(currentAttachmentGuids).size !== currentAttachmentGuids.length ||
                new Set(emittedAttachmentGuids).size !== emittedAttachmentGuids.length ||
                currentAttachmentGuids.length !== emittedAttachmentGuids.length ||
                currentAttachmentGuids.some(guid => !emittedAttachmentGuids.includes(guid))
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["attachments"],
                    message: "complete topology requires exactly the surviving hydrated attachments"
                });
            }
        }

        if (!retractionEvidence) return;
        if (message.subject !== null) {
            ctx.addIssue({ code: "custom", path: ["subject"], message: "retracted message subject must be cleared" });
        }
        if (message.payloadData !== undefined) {
            ctx.addIssue({
                code: "custom",
                path: ["payloadData"],
                message: "retracted rich-link payload data must be omitted"
            });
        }

        const editedParts = message.messageSummaryInfo?.editedParts ?? {};
        if (!topology.complete) {
            if (message.text !== null || (message.attachments !== undefined && message.attachments.length > 0)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["messagePartTopology"],
                    message: "incomplete retraction topology must clear body and attachment content"
                });
            }
            if (Object.values(editedParts).some(revisions => revisions.some(revision => revision.text !== null))) {
                ctx.addIssue({
                    code: "custom",
                    path: ["messageSummaryInfo", "editedParts"],
                    message: "incomplete retraction topology must clear revision text"
                });
            }
            return;
        }

        const currentPartIndexes = new Set(topology.currentParts.map(part => part.index));
        if (Object.keys(editedParts).some(partIndex => !currentPartIndexes.has(Number(partIndex)))) {
            ctx.addIssue({
                code: "custom",
                path: ["messageSummaryInfo", "editedParts"],
                message: "complete retraction topology may retain history only for surviving parts"
            });
        }
    });

/** Full strict producer shape, including every optional hydration emitted by `get-chats`. */
const QueryChatSchema = z
    .object({
        guid: z.string(),
        providerEpoch: QueryChatsRcsProviderEpochSchema.optional(),
        chatIdentifier: z.string().nullable(),
        displayName: z.string().nullable(),
        style: QueryChatsNullableFiniteNumberSchema,
        isArchived: z.boolean(),
        groupId: z.string().nullable(),
        participants: z.array(QueryChatsHandleSchema).optional(),
        lastMessage: QueryChatsLastMessageSchema.nullable().optional(),
        backgroundChannelGuid: z.string().nullable().optional(),
        lastReadMessageTimestamp: QueryChatsNullableFiniteNumberSchema.optional()
    })
    .strict();

export const QueryChatsResultSchema = z.object({ chats: z.array(QueryChatSchema) }).strict();
export type QueryChatsResult = z.infer<typeof QueryChatsResultSchema>;

/**
 * The Scheduled Messages picker always requests participants and never requests `lastMessage`.
 * This request-conditioned result prevents an unhydrated row from producing a false group label.
 */
const SchedulingChatSchema = QueryChatSchema.omit({ participants: true, lastMessage: true })
    .extend({ participants: z.array(QueryChatsHandleSchema) })
    .strict();
export const SchedulingChatsResultSchema = z.object({ chats: z.array(SchedulingChatSchema) }).strict();
export type SchedulingChatsResult = z.infer<typeof SchedulingChatsResultSchema>;

export const ScheduledMessageUuidSchema = z.guid();
export const ScheduledUnixMillisecondsSchema = z.number().int().nonnegative();
export const ScheduledMessageMethodSchema = z.enum(["private-api", "apple-script", "narrow-attachment"]);
export const ScheduledMessageIntervalTypeSchema = z.enum(["hourly", "daily", "weekly", "monthly", "yearly"]);

export const ScheduledMessageScheduleInputSchema = z.discriminatedUnion("type", [
    // Older dashboard payloads include interval fields even for `once`; Zod strips those
    // irrelevant keys while retaining the valid one-time schedule.
    z.object({ type: z.literal("once") }),
    z.object({
        type: z.literal("recurring"),
        interval: z.coerce.number().int().positive(),
        intervalType: ScheduledMessageIntervalTypeSchema
    })
]);
export type ScheduledMessageScheduleInput = z.infer<typeof ScheduledMessageScheduleInputSchema>;

const ScheduledAttachmentNameSchema = z.string().min(1);
const ScheduledAttachmentDataSchema = z
    .string()
    .min(1)
    .refine(isCanonicalBase64, { message: "attachmentData must be canonical base64" });

interface ScheduledFidelityFields<Attachment extends string | null = string> {
    subject?: string;
    method?: z.infer<typeof ScheduledMessageMethodSchema>;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
    attachmentName?: Attachment;
    attachmentData?: Attachment;
}

interface ScheduledFidelityEnvelope<
    Attachment extends string | null = string
> extends ScheduledFidelityFields<Attachment> {
    payload?: ScheduledFidelityFields<Attachment>;
}

const preferNestedScheduledField = <T>(nested: T | undefined, flat: T | undefined): T | undefined =>
    nested !== undefined ? nested : flat;

function effectiveScheduledFidelity<Attachment extends string | null>(
    input: ScheduledFidelityEnvelope<Attachment>
): ScheduledFidelityFields<Attachment> {
    const payload = input.payload ?? {};
    return {
        subject: preferNestedScheduledField(payload.subject, input.subject),
        method: preferNestedScheduledField(payload.method, input.method),
        effectId: preferNestedScheduledField(payload.effectId, input.effectId),
        selectedMessageGuid: preferNestedScheduledField(payload.selectedMessageGuid, input.selectedMessageGuid),
        partIndex: preferNestedScheduledField(payload.partIndex, input.partIndex),
        attachmentName: preferNestedScheduledField(payload.attachmentName, input.attachmentName),
        attachmentData: preferNestedScheduledField(payload.attachmentData, input.attachmentData)
    };
}

function scheduledAppleScriptCannotHonor(fields: ScheduledFidelityFields<string | null>): boolean {
    return Boolean(
        fields.attachmentName ||
        fields.subject ||
        fields.effectId ||
        fields.selectedMessageGuid ||
        fields.partIndex !== undefined
    );
}

function refineScheduledFidelity(input: ScheduledFidelityEnvelope<string | null>, context: z.RefinementCtx): void {
    const fields = effectiveScheduledFidelity(input);
    const name = fields.attachmentName;
    const data = fields.attachmentData;
    const preserves = name === undefined && data === undefined;
    const removes = name === null && data === null;
    const replaces = typeof name === "string" && typeof data === "string";
    if (!preserves && !removes && !replaces) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name === undefined ? "attachmentName" : "attachmentData"],
            message: "attachmentName and attachmentData must both be omitted, both be strings, or both be null"
        });
    }
    if (fields.method === "apple-script" && scheduledAppleScriptCannotHonor(fields)) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["method"],
            message: "apple-script cannot send attachments or subject/effect/reply fidelity"
        });
    }
}

function refineRetiredScheduledCreate(
    input: ScheduledFidelityEnvelope<string> & { schedule?: z.infer<typeof ScheduledMessageScheduleInputSchema> },
    context: z.RefinementCtx
): void {
    const fields = effectiveScheduledFidelity(input);
    const name = fields.attachmentName;
    const data = fields.attachmentData;
    if ((name === undefined) !== (data === undefined)) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name === undefined ? "attachmentName" : "attachmentData"],
            message: "attachmentName and attachmentData must both be omitted or both be strings"
        });
    }
    const hasUnsupportedFidelity =
        fields.subject !== undefined ||
        fields.effectId !== undefined ||
        fields.selectedMessageGuid !== undefined ||
        fields.partIndex !== undefined;
    const narrowAttachment = fields.method === "narrow-attachment";
    if (
        fields.method === "private-api" ||
        hasUnsupportedFidelity ||
        (narrowAttachment && (name === undefined || data === undefined || input.schedule?.type === "recurring")) ||
        (!narrowAttachment && (name !== undefined || data !== undefined))
    ) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["method"],
            message: "new scheduled messages support plain-text apple-script or one-time narrow attachments only"
        });
    }
}

function refineRetiredScheduledUpdate(input: ScheduledFidelityEnvelope<string | null>, context: z.RefinementCtx): void {
    refineScheduledFidelity(input, context);
    const fields = effectiveScheduledFidelity(input);
    if (fields.method === "private-api" || fields.method === "narrow-attachment") {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["method"],
            message:
                fields.method === "private-api"
                    ? "private-api scheduled delivery is retired; convert the message to apple-script"
                    : "scheduled attachments cannot be edited"
        });
    }
    if (typeof fields.attachmentName === "string" || typeof fields.attachmentData === "string") {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["attachmentName"],
            message: "scheduled attachments cannot be added or replaced because Private API is retired"
        });
    }
    if (
        fields.subject !== undefined ||
        fields.effectId !== undefined ||
        fields.selectedMessageGuid !== undefined ||
        fields.partIndex !== undefined
    ) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["method"],
            message: "subject, effect, and reply fidelity cannot be added because Private API is retired"
        });
    }
}

const ScheduledMessagePayloadFields = {
    chatGuid: z.string().optional(),
    message: z.string().optional(),
    text: z.string().optional(),
    subject: z.string().optional(),
    method: ScheduledMessageMethodSchema.optional(),
    effectId: z.string().optional(),
    selectedMessageGuid: z.string().optional(),
    partIndex: z.coerce.number().int().optional(),
    attachmentName: ScheduledAttachmentNameSchema.optional(),
    attachmentData: ScheduledAttachmentDataSchema.optional()
};

const ScheduledMessagePayloadInputSchema = z.object(ScheduledMessagePayloadFields).optional();
const ScheduledMessageUpdatePayloadInputSchema = z
    .object({
        ...ScheduledMessagePayloadFields,
        attachmentName: ScheduledAttachmentNameSchema.nullable().optional(),
        attachmentData: ScheduledAttachmentDataSchema.nullable().optional()
    })
    .optional();

/** Dashboard-nested and legacy-flat create shapes normalize at the server operation boundary. */
export const CreateScheduledMessageInputSchema = z
    .object({
        payload: ScheduledMessagePayloadInputSchema,
        chatGuid: z.string().optional(),
        text: z.string().optional(),
        message: z.string().optional(),
        scheduledFor: z.coerce.number().int().positive(),
        schedule: ScheduledMessageScheduleInputSchema.optional(),
        subject: z.string().optional(),
        method: ScheduledMessageMethodSchema.optional(),
        effectId: z.string().optional(),
        selectedMessageGuid: z.string().optional(),
        partIndex: z.coerce.number().int().optional(),
        attachmentName: ScheduledAttachmentNameSchema.optional(),
        attachmentData: ScheduledAttachmentDataSchema.optional()
    })
    .superRefine(refineRetiredScheduledCreate);
export type CreateScheduledMessageContractInput = z.infer<typeof CreateScheduledMessageInputSchema>;
/** Canonical flat browser create shape; the server schema separately retains legacy envelopes. */
export type CreateScheduledMessageInput = Omit<
    CreateScheduledMessageContractInput,
    "payload" | "message" | "chatGuid" | "text"
> &
    Required<Pick<CreateScheduledMessageContractInput, "chatGuid" | "text">>;

/** The item id is path-only in the browser client; every other field forms the update body. */
export const UpdateScheduledMessageInputSchema = z
    .object({
        id: z.string().min(1),
        payload: ScheduledMessageUpdatePayloadInputSchema,
        chatGuid: z.string().optional(),
        text: z.string().optional(),
        message: z.string().optional(),
        scheduledFor: z.coerce.number().int().positive().optional(),
        schedule: ScheduledMessageScheduleInputSchema.optional(),
        subject: z.string().optional(),
        method: ScheduledMessageMethodSchema.optional(),
        effectId: z.string().optional(),
        selectedMessageGuid: z.string().optional(),
        partIndex: z.coerce.number().int().optional(),
        attachmentName: ScheduledAttachmentNameSchema.nullable().optional(),
        attachmentData: ScheduledAttachmentDataSchema.nullable().optional()
    })
    .superRefine(refineRetiredScheduledUpdate);
export type UpdateScheduledMessageContractInput = z.infer<typeof UpdateScheduledMessageInputSchema>;
/** Canonical flat browser update shape; `id` is used only to construct the item URL. */
export type UpdateScheduledMessageInput = Omit<UpdateScheduledMessageContractInput, "payload" | "message">;

/** Frozen legacy recurrence output; older rows may omit recurrence details or retain them on `once`. */
export const ScheduledMessageScheduleResultSchema = z
    .object({
        type: z.enum(["once", "recurring"]),
        interval: z.number().int().positive().optional(),
        intervalType: ScheduledMessageIntervalTypeSchema.optional()
    })
    .strict();

/** Frozen public scheduled-message result; persistence-only fields never cross this boundary. */
export const ScheduledMessageResultSchema = z
    .object({
        id: ScheduledMessageUuidSchema,
        chatGuid: z.string(),
        text: z.string(),
        scheduledFor: ScheduledUnixMillisecondsSchema,
        status: z.enum(["pending", "sending", "sent", "failed"]),
        schedule: ScheduledMessageScheduleResultSchema.optional(),
        subject: z.string().nullable().optional(),
        method: ScheduledMessageMethodSchema.nullable().optional(),
        effectId: z.string().nullable().optional(),
        selectedMessageGuid: z.string().nullable().optional(),
        partIndex: z.number().int().nullable().optional(),
        sentAt: ScheduledUnixMillisecondsSchema.nullable().optional(),
        attachmentName: z.string().nullable().optional(),
        error: z.string().optional()
    })
    .strict();
export type ScheduledMessageResult = z.infer<typeof ScheduledMessageResultSchema>;

/** Legacy adapters may include a query/body credential in an otherwise empty collection read. */
export const ListScheduledMessagesInputSchema = z.object({}).passthrough();
export type ListScheduledMessagesInput = z.infer<typeof ListScheduledMessagesInputSchema>;

export const ListScheduledMessagesResultSchema = z
    .object({ scheduledMessages: z.array(ScheduledMessageResultSchema) })
    .strict();
export type ListScheduledMessagesResult = z.infer<typeof ListScheduledMessagesResultSchema>;

/** Legacy scheduled-message route ids are any non-empty string; the server strips unrelated keys. */
export const DeleteScheduledMessageInputSchema = z.object({ id: z.string().min(1) });
export type DeleteScheduledMessageInput = z.infer<typeof DeleteScheduledMessageInputSchema>;

export const DeleteScheduledMessageResultSchema = DeleteWebhookResultSchema;
export type DeleteScheduledMessageResult = z.infer<typeof DeleteScheduledMessageResultSchema>;

/** Keep passthrough compatibility for v1 adapters that include credentials in collection input. */
export const DeleteAllScheduledMessagesInputSchema = z.object({}).passthrough();
export type DeleteAllScheduledMessagesInput = z.infer<typeof DeleteAllScheduledMessagesInputSchema>;

export const DeleteAllScheduledMessagesResultSchema = PurgeDevicesResultSchema;
export type DeleteAllScheduledMessagesResult = z.infer<typeof DeleteAllScheduledMessagesResultSchema>;

export const RcsReauthCookiesInputSchema = z
    .object({
        cookies: z.string().min(1).max(RCS_REAUTH_COOKIES_MAX_LENGTH)
    })
    .strict();
export type RcsReauthCookiesInput = z.infer<typeof RcsReauthCookiesInputSchema>;

const RcsReauthCookiesAppliedResultSchema = z
    .object({
        reauthed: z.literal(true),
        ok: z.literal(true),
        connected: z.boolean()
    })
    .strict();

const RcsReauthCookiesStagedResultSchema = z
    .object({
        reauthed: z.literal(false),
        staged: z.literal(true),
        connected: z.literal(false),
        message: z.string().min(1).max(RCS_REAUTH_MESSAGE_MAX_LENGTH)
    })
    .strict();

export const RcsReauthCookiesResultSchema = z.discriminatedUnion("reauthed", [
    RcsReauthCookiesAppliedResultSchema,
    RcsReauthCookiesStagedResultSchema
]);
export type RcsReauthCookiesResult = z.infer<typeof RcsReauthCookiesResultSchema>;

/** One server-side dashboard alert as it crosses the HTTP boundary. */
export const AdminAlertSchema = z
    .object({
        id: z.string().min(1).max(256),
        type: z.string().min(1).max(64),
        value: z.string().max(16_384),
        created: UnixTimeMillisecondsSchema,
        isRead: z.boolean()
    })
    .strict();
export type AdminAlert = z.infer<typeof AdminAlertSchema>;

export const ListAlertsResultSchema = z.object({ alerts: z.array(AdminAlertSchema) }).strict();
export type ListAlertsResult = z.infer<typeof ListAlertsResultSchema>;

export const ClearAlertsResultSchema = z.object({ removed: NonNegativeSafeIntegerSchema }).strict();
export type ClearAlertsResult = z.infer<typeof ClearAlertsResultSchema>;

export const MarkAlertsReadInputSchema = z.object({ ids: z.array(z.string().min(1).max(256)).max(1_000) }).strict();
export type MarkAlertsReadInput = z.infer<typeof MarkAlertsReadInputSchema>;

export const MarkAlertsReadResultSchema = z.object({ updated: NonNegativeSafeIntegerSchema }).strict();
export type MarkAlertsReadResult = z.infer<typeof MarkAlertsReadResultSchema>;

export const ClearLogsResultSchema = z
    .object({
        memoryEntriesRemoved: NonNegativeSafeIntegerSchema,
        diskFilesRemoved: NonNegativeSafeIntegerSchema,
        diskBytesRemoved: NonNegativeSafeIntegerSchema,
        memoryCleared: z.boolean(),
        diskCleared: z.boolean(),
        complete: z.boolean()
    })
    .strict();
export type ClearLogsResult = z.infer<typeof ClearLogsResultSchema>;

const AdminHealthRequirementSchema = z.enum(["required", "optional"]);
const AdminHealthClassificationSchema = z
    .object({
        state: z.enum(["healthy", "degraded", "unhealthy"]),
        requirement: AdminHealthRequirementSchema
    })
    .strict();
const LegacyAdminHealthServiceSchema = z.object({ ok: z.boolean() }).strict();
const ClassifiedHealthyAdminHealthServiceSchema = z
    .object({
        ok: z.literal(true),
        classification: AdminHealthClassificationSchema.extend({
            state: z.literal("healthy")
        }).strict()
    })
    .strict();
const ClassifiedNonHealthyAdminHealthServiceSchema = z
    .object({
        ok: z.literal(false),
        classification: AdminHealthClassificationSchema.extend({
            state: z.enum(["degraded", "unhealthy"])
        }).strict()
    })
    .strict();
const AdminHealthServiceSchema = z.union([
    LegacyAdminHealthServiceSchema,
    ClassifiedHealthyAdminHealthServiceSchema,
    ClassifiedNonHealthyAdminHealthServiceSchema
]);
const AdminHealthServicesSchema = z
    .record(z.string().min(1).max(128), AdminHealthServiceSchema)
    .refine(services => Object.keys(services).length <= 64, "Too many health services");

/** Renderer-safe daemon readiness: classifications only, never free-form reporter detail. */
export const AdminHealthResultSchema = z
    .object({
        ready: z.boolean(),
        state: z.enum(["healthy", "degraded", "unhealthy"]),
        services: AdminHealthServicesSchema
    })
    .strict();
export type AdminHealthResult = z.infer<typeof AdminHealthResultSchema>;

type AdminDashboardOperationMap = {
    readonly [K in keyof typeof AdminDashboardRoutes]: (typeof AdminDashboardRoutes)[K] & {
        readonly inputSchema?: z.ZodTypeAny;
        readonly outputSchema: z.ZodTypeAny;
    };
};

/**
 * A foundation-sized descriptor map. Routing metadata comes from the dependency-free browser map;
 * this server layer attaches authoritative Zod schemas. The mapped type makes missing, renamed, or
 * extra route keys a compile error.
 */
export const AdminDashboardOperations = {
    getConfig: {
        ...AdminDashboardRoutes.getConfig,
        inputSchema: GetConfigInputSchema,
        outputSchema: SanitizedConfigResultSchema
    },
    getConfigSnapshot: {
        ...AdminDashboardRoutes.getConfigSnapshot,
        outputSchema: ConfigSnapshotResultSchema
    },
    updateConfig: {
        ...AdminDashboardRoutes.updateConfig,
        inputSchema: UpdateConfigInputSchema,
        outputSchema: SanitizedConfigResultSchema
    },
    getAdminHealth: {
        ...AdminDashboardRoutes.getAdminHealth,
        outputSchema: AdminHealthResultSchema
    },
    getEnvironment: {
        ...AdminDashboardRoutes.getEnvironment,
        outputSchema: EnvironmentInfoSchema
    },
    getCapabilityMatrix: {
        ...AdminDashboardRoutes.getCapabilityMatrix,
        outputSchema: AdminCapabilityMatrixResultSchema
    },
    getRuntimeIdentity: {
        ...AdminDashboardRoutes.getRuntimeIdentity,
        outputSchema: RuntimeIdentityResultSchema
    },
    getAutoStartStatus: {
        ...AdminDashboardRoutes.getAutoStartStatus,
        outputSchema: AutoStartRuntimeStatusSchema
    },
    reconcileAutoStart: {
        ...AdminDashboardRoutes.reconcileAutoStart,
        inputSchema: ReconcileAutoStartInputSchema,
        outputSchema: AutoStartRuntimeStatusSchema
    },
    getKeepAwakeStatus: {
        ...AdminDashboardRoutes.getKeepAwakeStatus,
        outputSchema: KeepAwakeRuntimeStatusSchema
    },
    reconcileKeepAwake: {
        ...AdminDashboardRoutes.reconcileKeepAwake,
        inputSchema: ReconcileKeepAwakeInputSchema,
        outputSchema: KeepAwakeRuntimeStatusSchema
    },
    getFcmStatus: {
        ...AdminDashboardRoutes.getFcmStatus,
        outputSchema: FcmStatusSchema
    },
    getWebPushStatus: {
        ...AdminDashboardRoutes.getWebPushStatus,
        outputSchema: WebPushStatusSchema
    },
    getAttachmentCacheInfo: {
        ...AdminDashboardRoutes.getAttachmentCacheInfo,
        outputSchema: AttachmentCacheInfoSchema
    },
    clearAttachmentCache: {
        ...AdminDashboardRoutes.clearAttachmentCache,
        outputSchema: AttachmentCacheClearResultSchema
    },
    listDevices: {
        ...AdminDashboardRoutes.listDevices,
        outputSchema: ListDevicesResultSchema
    },
    sendTestNotification: {
        ...AdminDashboardRoutes.sendTestNotification,
        outputSchema: SendTestNotificationResultSchema
    },
    removeDevice: {
        ...AdminDashboardRoutes.removeDevice,
        inputSchema: AdminRemoveDeviceInputSchema,
        outputSchema: AdminRemoveDeviceResultSchema
    },
    purgeDevices: {
        ...AdminDashboardRoutes.purgeDevices,
        outputSchema: PurgeDevicesResultSchema
    },
    listDeviceCredentials: {
        ...AdminDashboardRoutes.listDeviceCredentials,
        outputSchema: ListDeviceCredentialsResultSchema
    },
    issueDeviceCredential: {
        ...AdminDashboardRoutes.issueDeviceCredential,
        inputSchema: IssueDeviceCredentialInputSchema,
        outputSchema: IssueDeviceCredentialResultSchema
    },
    revokeDeviceCredential: {
        ...AdminDashboardRoutes.revokeDeviceCredential,
        inputSchema: RevokeDeviceCredentialInputSchema,
        outputSchema: RevokeDeviceCredentialResultSchema
    },
    generateVapidKeys: {
        ...AdminDashboardRoutes.generateVapidKeys,
        inputSchema: GenerateVapidKeysInputSchema,
        outputSchema: GenerateVapidKeysResultSchema
    },
    setWebPushSubject: {
        ...AdminDashboardRoutes.setWebPushSubject,
        inputSchema: SetWebPushSubjectInputSchema,
        outputSchema: WebPushMutationResultSchema
    },
    disableWebPush: {
        ...AdminDashboardRoutes.disableWebPush,
        inputSchema: DisableWebPushInputSchema,
        outputSchema: WebPushMutationResultSchema
    },
    setFcmServiceAccount: {
        ...AdminDashboardRoutes.setFcmServiceAccount,
        inputSchema: SetFcmServiceAccountInputSchema,
        outputSchema: SetFcmServiceAccountResultSchema
    },
    clearFcmServiceAccount: {
        ...AdminDashboardRoutes.clearFcmServiceAccount,
        inputSchema: ClearFcmServiceAccountInputSchema,
        outputSchema: FcmMutationResultSchema
    },
    setFcmOAuthClient: {
        ...AdminDashboardRoutes.setFcmOAuthClient,
        inputSchema: SetFcmOAuthClientInputSchema,
        outputSchema: SetFcmOAuthClientResultSchema
    },
    startFirebaseSetup: {
        ...AdminDashboardRoutes.startFirebaseSetup,
        inputSchema: StartFirebaseSetupInputSchema,
        outputSchema: StartFirebaseSetupResultSchema
    },
    getFirebaseSetupStatus: {
        ...AdminDashboardRoutes.getFirebaseSetupStatus,
        outputSchema: FirebaseSetupStateSchema
    },
    getPublicIp: {
        ...AdminDashboardRoutes.getPublicIp,
        outputSchema: PublicIpResultSchema
    },
    syncCloudflareDdns: {
        ...AdminDashboardRoutes.syncCloudflareDdns,
        inputSchema: SyncCloudflareDdnsInputSchema,
        outputSchema: CloudflareDdnsSyncResultSchema
    },
    activateLan: {
        ...AdminDashboardRoutes.activateLan,
        inputSchema: ActivateLanInputSchema,
        outputSchema: ActivateLanResultSchema
    },
    startZrok: {
        ...AdminDashboardRoutes.startZrok,
        inputSchema: StartZrokInputSchema,
        outputSchema: ZrokStartResultSchema
    },
    listContacts: {
        ...AdminDashboardRoutes.listContacts,
        outputSchema: ContactsResultSchema
    },
    queryContacts: {
        ...AdminDashboardRoutes.queryContacts,
        inputSchema: QueryContactsInputSchema,
        outputSchema: ContactsResultSchema
    },
    contactPermissionStatus: {
        ...AdminDashboardRoutes.contactPermissionStatus,
        outputSchema: ContactPermissionResultSchema
    },
    requestContactPermission: {
        ...AdminDashboardRoutes.requestContactPermission,
        outputSchema: ContactPermissionResultSchema
    },
    getPermissions: {
        ...AdminDashboardRoutes.getPermissions,
        outputSchema: PermissionsResultSchema
    },
    getPrivateApiRequirements: {
        ...AdminDashboardRoutes.getPrivateApiRequirements,
        outputSchema: PrivateApiRequirementsResultSchema
    },
    getPrivateApiStatus: {
        ...AdminDashboardRoutes.getPrivateApiStatus,
        outputSchema: PrivateApiStatusSchema
    },
    reinjectHelper: {
        ...AdminDashboardRoutes.reinjectHelper,
        inputSchema: ReinjectHelperInputSchema,
        outputSchema: ReinjectHelperResultSchema
    },
    getTlsStatus: {
        ...AdminDashboardRoutes.getTlsStatus,
        outputSchema: TlsRuntimeStatusSchema
    },
    issueLetsEncrypt: {
        ...AdminDashboardRoutes.issueLetsEncrypt,
        inputSchema: IssueLetsEncryptInputSchema,
        outputSchema: IssueLetsEncryptResultSchema
    },
    getFindMyKeyStatus: {
        ...AdminDashboardRoutes.getFindMyKeyStatus,
        outputSchema: FindMyKeysStatusSchema
    },
    importFindMyKeys: {
        ...AdminDashboardRoutes.importFindMyKeys,
        inputSchema: ImportFindMyKeysInputSchema,
        outputSchema: ImportFindMyKeysResultSchema
    },
    getRcsStatus: {
        ...AdminDashboardRoutes.getRcsStatus,
        inputSchema: RcsStatusInputSchema,
        outputSchema: RcsStatusResultSchema
    },
    getRcsPairStatus: {
        ...AdminDashboardRoutes.getRcsPairStatus,
        inputSchema: RcsPairStatusInputSchema,
        outputSchema: RcsPairStatusResultSchema
    },
    startRcsPairing: {
        ...AdminDashboardRoutes.startRcsPairing,
        inputSchema: RcsPairStartInputSchema,
        outputSchema: RcsPairStartResultSchema
    },
    unpairRcs: {
        ...AdminDashboardRoutes.unpairRcs,
        inputSchema: RcsUnpairInputSchema,
        outputSchema: RcsUnpairResultSchema
    },
    reauthRcsCookies: {
        ...AdminDashboardRoutes.reauthRcsCookies,
        inputSchema: RcsReauthCookiesInputSchema,
        outputSchema: RcsReauthCookiesResultSchema
    },
    runMessageBackupNow: {
        ...AdminDashboardRoutes.runMessageBackupNow,
        inputSchema: MessageBackupEmptyInputSchema,
        outputSchema: RunMessageBackupNowResultSchema
    },
    getMessageBackupStatus: {
        ...AdminDashboardRoutes.getMessageBackupStatus,
        inputSchema: MessageBackupEmptyInputSchema,
        outputSchema: MessageBackupStatusResultSchema
    },
    testMessageBackupConnection: {
        ...AdminDashboardRoutes.testMessageBackupConnection,
        inputSchema: MessageBackupEmptyInputSchema,
        outputSchema: TestMessageBackupConnectionResultSchema
    },
    listWebhooks: {
        ...AdminDashboardRoutes.listWebhooks,
        inputSchema: ListWebhooksInputSchema,
        outputSchema: ListWebhooksResultSchema
    },
    createWebhook: {
        ...AdminDashboardRoutes.createWebhook,
        inputSchema: CreateWebhookInputSchema,
        outputSchema: WebhookResultSchema
    },
    updateWebhook: {
        ...AdminDashboardRoutes.updateWebhook,
        inputSchema: UpdateWebhookInputSchema,
        outputSchema: WebhookResultSchema
    },
    deleteWebhook: {
        ...AdminDashboardRoutes.deleteWebhook,
        inputSchema: DeleteWebhookInputSchema,
        outputSchema: DeleteWebhookResultSchema
    },
    queryChats: {
        ...AdminDashboardRoutes.queryChats,
        inputSchema: QueryChatsInputSchema,
        outputSchema: QueryChatsResultSchema
    },
    listScheduledMessages: {
        ...AdminDashboardRoutes.listScheduledMessages,
        inputSchema: ListScheduledMessagesInputSchema,
        outputSchema: ListScheduledMessagesResultSchema
    },
    createScheduledMessage: {
        ...AdminDashboardRoutes.createScheduledMessage,
        inputSchema: CreateScheduledMessageInputSchema,
        outputSchema: ScheduledMessageResultSchema
    },
    updateScheduledMessage: {
        ...AdminDashboardRoutes.updateScheduledMessage,
        inputSchema: UpdateScheduledMessageInputSchema,
        outputSchema: ScheduledMessageResultSchema
    },
    deleteScheduledMessage: {
        ...AdminDashboardRoutes.deleteScheduledMessage,
        inputSchema: DeleteScheduledMessageInputSchema,
        outputSchema: DeleteScheduledMessageResultSchema
    },
    deleteAllScheduledMessages: {
        ...AdminDashboardRoutes.deleteAllScheduledMessages,
        inputSchema: DeleteAllScheduledMessagesInputSchema,
        outputSchema: DeleteAllScheduledMessagesResultSchema
    },
    getStatisticsSnapshot: {
        ...AdminDashboardRoutes.getStatisticsSnapshot,
        inputSchema: StatisticsSnapshotInputSchema,
        outputSchema: StatisticsSnapshotResultSchema
    },
    listAlerts: {
        ...AdminDashboardRoutes.listAlerts,
        outputSchema: ListAlertsResultSchema
    },
    clearAlerts: {
        ...AdminDashboardRoutes.clearAlerts,
        outputSchema: ClearAlertsResultSchema
    },
    markAlertsAsRead: {
        ...AdminDashboardRoutes.markAlertsAsRead,
        inputSchema: MarkAlertsReadInputSchema,
        outputSchema: MarkAlertsReadResultSchema
    },
    clearLogs: {
        ...AdminDashboardRoutes.clearLogs,
        outputSchema: ClearLogsResultSchema
    }
} as const satisfies AdminDashboardOperationMap;

export type AdminDashboardOperationName = keyof typeof AdminDashboardOperations;

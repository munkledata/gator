import { AdminDashboardEvents, type DeviceCredentialScope } from "@bluebubbles/admin-contract";
import { randomUUID } from "node:crypto";
import {
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES,
    isCanonicalFcmPushUuidV4
} from "@bluebubbles/protocol";
import {
    createFcmFirebaseMutationCoordinator,
    createWebPushMutationCoordinator,
    type FcmFirebaseMutationCoordinator,
    type WebPushMutationCoordinator
} from "../api/operations/adminOperations";
import type { ConfigService } from "../config/ConfigService";
import type { NotificationsConfig } from "../config/configSchema";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { isPublicHttpsUrl } from "../networking/webhook";
import type { OutboundResolver } from "../networking/outboundRequest";
import type { MessageFanoutEvent } from "../serialize/messageFanout";
import { capMessagePushPayload } from "../serialize/pushPayloadCap";
import { buildNotificationRegistry } from "./buildNotificationRegistry";
import { isFcmCredentialRefusal, type FcmFetch } from "./FcmProvider";
import type { DeliveryResult, NotificationRegistry } from "./NotificationRegistry";
import type { NotificationPayload } from "./types";
import { FirebaseSetupService } from "./fcm/FirebaseSetupService";
import {
    encryptFcmPayload,
    encryptFcmPayloadV3,
    FCM_ENCRYPTION_TYPE,
    FCM_ENCRYPTION_TYPE_V3,
    isCanonicalFcmPushEncryptionKey
} from "./fcm/fcmPayloadCrypto";
import type { OAuthFetch } from "./fcm/googleOAuth";
import { parseServiceAccount, type FcmServiceAccount } from "./fcm/serviceAccount";
import type { JwtSigner } from "./fcm/sign";
import {
    createWebPushTransport,
    type ManagedWebPushTransport,
    type TestOnlyWebPushFetch
} from "./webpush/WebPushSender";

const NOTIFICATION_RETAINED_LOG_COUNT_MAX = 10_000;
const TEST_PUSH_FAILURE_MESSAGE = "One or more test notifications could not be delivered. Check the local server logs.";
const FCM_V3_EVENT_TTL_MS = {
    "new-message": FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    "updated-message": FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    "message-deleted": FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    "message-send-error": FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    // A late read hint is stale, so it expires quickly. Only V3 devices carry this lifetime (it is
    // in the V3 envelope); V2 and Web Push copies have no expiry, which is safe because the payload
    // names its read-through message and a current app marks read only up to it.
    "chat-read-status-changed": 2 * 60 * 1_000,
    "test-notification": 5 * 60 * 1_000,
    "rcs-bridge-down": 60 * 60 * 1_000,
    // Apple deregistered an iMessage address. The app drops this event once it is 6 hours old.
    "imessage-aliases-removed": 6 * 60 * 60 * 1_000
} as const;
type FcmV3EventType = keyof typeof FCM_V3_EVENT_TTL_MS;

export type PushMessageEvent = MessageFanoutEvent | "message-send-error";

const PUSH_MESSAGE_EVENT_LOG_LABELS: Record<PushMessageEvent, PushMessageEvent> = {
    "new-message": "new-message",
    "updated-message": "updated-message",
    "message-deleted": "message-deleted",
    "message-send-error": "message-send-error",
    "chat-read-status-changed": "chat-read-status-changed"
};

export interface TestPushResult {
    total: number;
    sent: number;
    failed: number;
    errors: string[];
    configured: boolean;
}

type NotificationConfigStore = Pick<ConfigStore, "getConfig" | "listDevices" | "removeDeviceIfDeliveryTargetMatches">;

export interface NotificationsCompositionOptions {
    configStore: NotificationConfigStore;
    configService: ConfigService;
    initialConfig: NotificationsConfig;
    redirectUri: string;
    /** Dashboard-only events such as the live OAuth setup state. */
    emitToAuthed: (event: string, data: unknown) => void;
    /** Credential-free config projections; production keeps them dashboard/compatibility-only. */
    emitConfig?: (event: string, data: unknown) => void;
    logger: Logger;
    firebaseSetupFetch?: OAuthFetch;
    fcmFetch?: FcmFetch;
    fcmSign?: JwtSigner;
    /** Stable nonsecret UUID read from the application DB; absent test compositions cannot emit V3. */
    readServerInstallationId?: () => string;
    now?: () => number;
    randomUuid?: () => string;
    webPushTestFetch?: TestOnlyWebPushFetch;
    webPushTestResolver?: OutboundResolver;
    /**
     * Told after each push what Google said about the FCM credentials: true when it refused them on
     * every FCM device it answered for, false when any FCM delivery got through. Network failures
     * and dead device tokens report nothing.
     */
    reportPushCredentials?: (refused: boolean) => void;
    /** Bulk scoped authority; a read failure suppresses the complete fanout rather than leaking. */
    readPushDeviceAuthority?: (requiredScopes: readonly DeviceCredentialScope[]) => {
        managedDeviceIds: ReadonlySet<string>;
        authorizedDeviceIds: ReadonlySet<string>;
        authorizedPrincipalIdsByDeviceId: ReadonlyMap<string, string>;
    };
}

export interface NotificationsComposition {
    firebaseSetup: FirebaseSetupService;
    webPushMutations: WebPushMutationCoordinator;
    fcmFirebaseMutations: FcmFirebaseMutationCoordinator;
    testPush: () => Promise<TestPushResult>;
    pushMessage: (type: PushMessageEvent, dto: unknown) => Promise<void>;
    pushBridgeAlert: (info: {
        alertType: string;
        title: string;
        body: string;
        providerEpoch: string | null;
    }) => Promise<void>;
    pushNewServer: (url: string) => Promise<void>;
    /** Apple deregistered these iMessage addresses on this Mac: a high-priority notice for the phones. */
    pushAliasesRemoved: (aliases: readonly string[]) => Promise<void>;
    beginStop: () => Promise<void>;
    services: {
        warmup: Service;
        webPushTransport: Service;
    };
}

function retainedNotificationLogCount(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, NOTIFICATION_RETAINED_LOG_COUNT_MAX);
}

function ownDataProperty(value: unknown, key: string): unknown {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    try {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch {
        return undefined;
    }
}

function ownNonemptyString(value: unknown, key: string): string | undefined {
    const candidate = ownDataProperty(value, key);
    return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function messageIdForV3(type: FcmV3EventType, data: unknown): string | undefined {
    let messageId: string | undefined;
    if (type === "new-message" || type === "updated-message" || type === "message-deleted") {
        messageId = ownNonemptyString(data, "guid");
    } else if (type === "message-send-error") {
        messageId = ownNonemptyString(data, "messageGuid") ?? ownNonemptyString(data, "guid");
        if (messageId === undefined) {
            messageId = ownNonemptyString(ownDataProperty(data, "message"), "guid");
        }
        messageId ??= ownNonemptyString(data, "tempGuid");
    }
    if (messageId === undefined) return undefined;
    if (
        messageId.includes("\0") ||
        Buffer.byteLength(messageId, "utf8") > FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES ||
        Buffer.from(messageId, "utf8").toString("utf8") !== messageId
    ) {
        return undefined;
    }
    return messageId;
}

function fcmV3IdentityForEvent(
    type: FcmV3EventType,
    data: unknown,
    now: () => number,
    randomUuid: () => string
): NonNullable<NotificationPayload["fcmV3Identity"]> | undefined {
    const issuedAt = now();
    const expiresAt = issuedAt + FCM_V3_EVENT_TTL_MS[type];
    const occurrenceId = randomUuid();
    if (
        !Number.isSafeInteger(issuedAt) ||
        issuedAt < 0 ||
        !Number.isSafeInteger(expiresAt) ||
        !isCanonicalFcmPushUuidV4(occurrenceId)
    ) {
        return undefined;
    }
    const requiresMessageId =
        type === "new-message" ||
        type === "updated-message" ||
        type === "message-deleted" ||
        type === "message-send-error";
    const messageId = messageIdForV3(type, data);
    if (requiresMessageId && messageId === undefined) return undefined;
    return {
        occurrenceId,
        ...(messageId === undefined ? {} : { messageId }),
        issuedAt,
        expiresAt
    };
}

function classifyWebPushTransportHealth(
    configStore: NotificationConfigStore,
    transport: Pick<ManagedWebPushTransport, "status">
): HealthStatus {
    let enabled: boolean;
    let configured: boolean;
    try {
        // One live snapshot owns the complete decision. Values and failures never enter detail.
        const webPush = configStore.getConfig().notifications.webpush;
        enabled = webPush.enabled === true;
        configured = Boolean(webPush.vapidPublicKey && webPush.vapidPrivateKey);
    } catch {
        return {
            ok: false,
            detail: "web push configuration is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }

    let runtime: ReturnType<ManagedWebPushTransport["status"]>;
    try {
        runtime = transport.status();
    } catch {
        return {
            ok: false,
            detail: "web push transport status is unavailable",
            classification: { state: "unhealthy", requirement: enabled ? "required" : "optional" }
        };
    }

    if (!enabled) {
        if (runtime.phase === "stopping" || runtime.hasCurrentWork || runtime.hasRetiredWork) {
            return {
                ok: false,
                detail: "web push transport is draining while disabled",
                classification: { state: "degraded", requirement: "optional" }
            };
        }
        return {
            ok: true,
            detail: "web push is disabled",
            classification: { state: "healthy", requirement: "optional" }
        };
    }

    if (!configured) {
        return {
            ok: false,
            detail: "web push configuration is incomplete",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (runtime.phase === "stopping") {
        return {
            ok: false,
            detail: "web push transport is stopping",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    if (runtime.phase === "stopped") {
        return {
            ok: false,
            detail: "web push transport is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (runtime.hasRetiredWork) {
        return {
            ok: false,
            detail: "previous web push work is still settling",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    return {
        ok: true,
        detail: "web push transport is available",
        classification: { state: "healthy", requirement: "required" }
    };
}

function classifyNotificationRegistryHealth(
    configStore: NotificationConfigStore,
    registry: Pick<NotificationRegistry, "has" | "status" | "fcmStatus">
): HealthStatus {
    let fcmEnabled: boolean;
    let webPushEnabled: boolean;
    let fcmAccount: ReturnType<typeof parseServiceAccount> = null;
    try {
        // Parse from one live configuration snapshot. The bounded parser returns a fresh, owned
        // three-field account or null; no credential value leaves this local comparison path.
        const notifications = configStore.getConfig().notifications;
        fcmEnabled = notifications.fcm.enabled === true;
        webPushEnabled = notifications.webpush.enabled === true;
        if (fcmEnabled) fcmAccount = parseServiceAccount(notifications.fcm.serviceAccount ?? null);
    } catch {
        return {
            ok: false,
            detail: "notification configuration is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }

    const required = fcmEnabled || webPushEnabled;
    let registryStatus: ReturnType<NotificationRegistry["status"]>;
    let fcmStatus: ReturnType<NotificationRegistry["fcmStatus"]> = null;
    let fcmRegistered: boolean;
    let webPushRegistered: boolean;
    try {
        registryStatus = registry.status();
        fcmRegistered = registry.has("fcm");
        webPushRegistered = registry.has("webpush");
        if (fcmRegistered) fcmStatus = registry.fcmStatus(fcmEnabled ? fcmAccount : null);
    } catch {
        return {
            ok: false,
            detail: "notification registry status is unavailable",
            classification: { state: "unhealthy", requirement: required ? "required" : "optional" }
        };
    }

    if (!required) {
        if (
            registryStatus.phase === "stopping" ||
            registryStatus.hasCurrentWork ||
            registryStatus.hasRetiredWork ||
            (fcmStatus !== null &&
                (fcmStatus.phase === "stopping" || fcmStatus.hasCurrentWork || fcmStatus.hasRetiredWork))
        ) {
            return {
                ok: false,
                detail: "notification work is draining while disabled",
                classification: { state: "degraded", requirement: "optional" }
            };
        }
        return {
            ok: true,
            detail: "notifications are disabled",
            classification: { state: "healthy", requirement: "optional" }
        };
    }

    if (fcmEnabled && !fcmAccount) {
        return {
            ok: false,
            detail: "FCM configuration is incomplete",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if ((fcmEnabled && !fcmRegistered) || (webPushEnabled && !webPushRegistered)) {
        return {
            ok: false,
            detail: "an enabled notification provider is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (registryStatus.phase === "stopping") {
        return {
            ok: false,
            detail: "notification registry is stopping",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    if (registryStatus.phase === "stopped") {
        return {
            ok: false,
            detail: "notification registry is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (registryStatus.hasRetiredWork) {
        return {
            ok: false,
            detail: "previous notification work is still settling",
            classification: { state: "degraded", requirement: "required" }
        };
    }

    // Web-Push-only readiness is owned by the separate transport reporter. This service proves
    // the shared registry and, when enabled, the FCM credential/token authority.
    if (!fcmEnabled) {
        if (
            fcmStatus !== null &&
            (fcmStatus.phase === "stopping" || fcmStatus.hasCurrentWork || fcmStatus.hasRetiredWork)
        ) {
            return {
                ok: false,
                detail: "disabled FCM work is still settling",
                classification: { state: "degraded", requirement: "required" }
            };
        }
        return {
            ok: true,
            detail: "notification registry is available",
            classification: { state: "healthy", requirement: "required" }
        };
    }
    if (!fcmStatus) {
        return {
            ok: false,
            detail: "FCM provider status is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (fcmStatus.phase === "stopping") {
        return {
            ok: false,
            detail: "FCM provider is stopping",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    if (fcmStatus.phase === "stopped") {
        return {
            ok: false,
            detail: "FCM provider is unavailable",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    if (fcmStatus.hasRetiredWork) {
        return {
            ok: false,
            detail: "previous FCM work is still settling",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    switch (fcmStatus.readiness) {
        case "ready":
            return {
                ok: true,
                detail: "notification registry and FCM credentials are ready",
                classification: { state: "healthy", requirement: "required" }
            };
        case "pending":
            return {
                ok: false,
                detail: "FCM credential verification is in progress",
                classification: { state: "degraded", requirement: "required" }
            };
        case "failed":
            return {
                ok: false,
                detail: "FCM credential verification failed and will retry on demand",
                classification: { state: "degraded", requirement: "required" }
            };
        case "unverified":
            return {
                ok: false,
                detail: "FCM credentials have not been verified",
                classification: { state: "degraded", requirement: "required" }
            };
        case "unconfigured":
            return {
                ok: false,
                detail: "FCM configuration is incomplete",
                classification: { state: "unhealthy", requirement: "required" }
            };
    }
    return {
        ok: false,
        detail: "FCM provider status is unavailable",
        classification: { state: "unhealthy", requirement: "required" }
    };
}

/** Compose Firebase setup, push providers, sinks, and their independently ordered services. */
export function composeNotifications(options: NotificationsCompositionOptions): NotificationsComposition {
    const now = options.now ?? Date.now;
    const randomUuid = options.randomUuid ?? randomUUID;

    // The installation id is read only when a V3 push needs it, so a damaged row skips V3
    // encrypted pushes instead of stopping Gator at startup. A failed read is tried again on the
    // next push; only a good id is kept.
    let cachedServerInstallationId: string | undefined;
    let serverInstallationIdUnreadable = false;
    const readServerInstallationId = (): string | undefined => {
        if (cachedServerInstallationId !== undefined) return cachedServerInstallationId;
        if (!options.readServerInstallationId) return undefined;
        try {
            const id = options.readServerInstallationId();
            if (!isCanonicalFcmPushUuidV4(id)) throw new Error("server installation identity is invalid");
            cachedServerInstallationId = id;
        } catch (error) {
            if (!serverInstallationIdUnreadable) {
                serverInstallationIdUnreadable = true;
                options.logger.warn(
                    `push: the saved server installation id could not be read, so V3 encrypted pushes are skipped; other pushes keep working; ${formatSafeErrorMetadata(error)}`
                );
            }
            return undefined;
        }
        if (serverInstallationIdUnreadable) {
            serverInstallationIdUnreadable = false;
            options.logger.info("push: the server installation id can be read again; V3 encrypted pushes resumed");
        }
        return cachedServerInstallationId;
    };

    let pushDeviceAuthorityUnreadable = false;
    const listAuthorizedDevices = async (requiredScopes: readonly DeviceCredentialScope[]) => {
        const devices = await options.configStore.listDevices();
        if (!options.readPushDeviceAuthority) {
            return devices.filter(
                device => device.provider !== "fcm" || device.pushEncryptionType !== FCM_PUSH_ENCRYPTION_TYPE_V3
            );
        }
        let authority: ReturnType<NonNullable<typeof options.readPushDeviceAuthority>>;
        try {
            authority = options.readPushDeviceAuthority([
                ...new Set<DeviceCredentialScope>([...requiredScopes, "push:self"])
            ]);
        } catch (error) {
            // Fail closed: send nothing while the saved device credentials cannot be checked.
            // Say so once when it starts, and once when it clears.
            if (!pushDeviceAuthorityUnreadable) {
                pushDeviceAuthorityUnreadable = true;
                options.logger.warn(
                    `push: saved device credentials could not be read, so pushes are paused; ${formatSafeErrorMetadata(error)}`
                );
            }
            return [];
        }
        if (pushDeviceAuthorityUnreadable) {
            pushDeviceAuthorityUnreadable = false;
            options.logger.info("push: saved device credentials can be read again; pushes resumed");
        }
        return devices.flatMap(device => {
            const managed = authority.managedDeviceIds.has(device.id);
            const authorized = authority.authorizedDeviceIds.has(device.id);
            if (managed && !authorized) return [];
            if (device.provider !== "fcm" || device.pushEncryptionType !== FCM_PUSH_ENCRYPTION_TYPE_V3) {
                return [device];
            }
            // V3 is never a shared-password/unmanaged compatibility path. Its identity must resolve
            // from the durable active credential that owns this exact device and required scopes.
            if (!managed || !authorized) return [];
            const principalId = authority.authorizedPrincipalIdsByDeviceId.get(device.id);
            if (!isCanonicalFcmPushUuidV4(principalId)) return [];
            return [{ ...device, pushEncryptionPrincipalId: principalId }];
        });
    };
    let saveProvisionedServiceAccount: ((account: FcmServiceAccount) => Promise<void>) | null = null;
    const firebaseSetup = new FirebaseSetupService({
        fetch: options.firebaseSetupFetch ?? globalThis.fetch,
        redirectUri: options.redirectUri,
        saveServiceAccount: async account => {
            const parsed = parseServiceAccount(account);
            if (!parsed || !saveProvisionedServiceAccount) {
                throw new Error("Firebase provisioning returned an invalid service account");
            }
            await saveProvisionedServiceAccount(parsed);
        },
        emit: state => options.emitToAuthed(AdminDashboardEvents.firebaseSetupStatus.name, state),
        logger: options.logger
    });
    const fcmFirebaseMutations = createFcmFirebaseMutationCoordinator({
        configService: options.configService,
        firebaseSetup,
        emit: options.emitConfig ?? options.emitToAuthed,
        logger: options.logger
    });
    saveProvisionedServiceAccount = account => fcmFirebaseMutations.saveProvisionedServiceAccount(account);
    const webPushMutations = createWebPushMutationCoordinator({
        configService: options.configService,
        emit: options.emitConfig ?? options.emitToAuthed
    });

    const webPushTransport = createWebPushTransport({
        logger: options.logger,
        testOnlyFetch: options.webPushTestFetch,
        resolver: options.webPushTestResolver,
        allow: isPublicHttpsUrl,
        vapid: () => {
            const webPush = options.configStore.getConfig().notifications.webpush;
            if (webPush.enabled !== true || !webPush.vapidPublicKey || !webPush.vapidPrivateKey) {
                return null;
            }
            return {
                publicKey: webPush.vapidPublicKey,
                privateKey: webPush.vapidPrivateKey,
                subject: webPush.vapidSubject || "mailto:webpush@gator.local"
            };
        }
    });
    const registry = buildNotificationRegistry(options.initialConfig, options.logger, {
        fcmFetch: options.fcmFetch,
        fcmSign: options.fcmSign,
        fcmCredentials: () => {
            const fcm = options.configStore.getConfig().notifications.fcm;
            return fcm.enabled === true ? parseServiceAccount(fcm.serviceAccount ?? null) : null;
        },
        encryptData: (device, payloadData, eventType, identity) => {
            const pushEncryptionKey = device.pushEncryptionKey;
            if (!isCanonicalFcmPushEncryptionKey(pushEncryptionKey)) return null;
            const json = JSON.stringify(payloadData);
            if (typeof json !== "string") throw new Error("FCM payload is not JSON serializable");
            const encryptionType = device.pushEncryptionType ?? FCM_PUSH_ENCRYPTION_TYPE;
            if (encryptionType === FCM_PUSH_ENCRYPTION_TYPE_V3) {
                const principalId = device.pushEncryptionPrincipalId;
                if (!isCanonicalFcmPushUuidV4(principalId) || identity === undefined) return null;
                const serverInstallationId = readServerInstallationId();
                if (serverInstallationId === undefined) return null;
                return {
                    data: encryptFcmPayloadV3(json, pushEncryptionKey, eventType, {
                        serverInstallationId,
                        principalId,
                        deviceId: device.id,
                        occurrenceId: identity.occurrenceId,
                        ...(identity.messageId === undefined ? {} : { messageId: identity.messageId }),
                        issuedAt: identity.issuedAt,
                        expiresAt: identity.expiresAt
                    }),
                    encryptionType: FCM_ENCRYPTION_TYPE_V3
                };
            }
            if (encryptionType !== FCM_PUSH_ENCRYPTION_TYPE) return null;
            return {
                data: encryptFcmPayload(json, pushEncryptionKey, eventType),
                encryptionType: FCM_ENCRYPTION_TYPE
            };
        },
        webpush: webPushTransport,
        webpushEnabled: () => options.configStore.getConfig().notifications.webpush.enabled === true,
        onDeadDevice: async device => {
            await options.configStore.removeDeviceIfDeliveryTargetMatches(device);
        }
    });

    let warmupTask: Promise<void> | null = null;
    let stopTask: Promise<void> | null = null;
    const beginStop = (): Promise<void> => {
        stopTask ??= registry.stop();
        return stopTask;
    };
    const warmupService: Service = {
        name: "notification-warm-up",
        start: () => {
            registry.start();
            stopTask = null;
            warmupTask ??= registry
                .warmUp()
                .catch(error =>
                    options.logger.warn(`backend: notification warm-up failed; ${formatSafeErrorMetadata(error)}`)
                );
        },
        stop: async () => {
            const stopping = beginStop();
            const outcomes = await Promise.allSettled([stopping, warmupTask ?? Promise.resolve()]);
            warmupTask = null;
            if (outcomes.some(outcome => outcome.status === "rejected")) {
                throw new Error("notification shutdown did not complete");
            }
        },
        health: () => {
            const status = classifyNotificationRegistryHealth(options.configStore, registry);
            // A push problem found while running turns this row Degraded. The row keeps its
            // required/optional classification (pushes are attempted even while notifications are
            // turned off), and a row that is already Unhealthy stays Unhealthy.
            if (status.classification?.state === "unhealthy") return status;
            const requirement = status.classification?.requirement ?? "required";
            if (pushDeviceAuthorityUnreadable) {
                return {
                    ok: false,
                    detail: "push notifications are paused because saved device credentials could not be read",
                    classification: { state: "degraded", requirement }
                };
            }
            if (serverInstallationIdUnreadable) {
                return {
                    ok: false,
                    detail: "V3 encrypted push notifications are skipped because the server installation id could not be read",
                    classification: { state: "degraded", requirement }
                };
            }
            return status;
        }
    };
    const webPushTransportService: Service = {
        name: "web-push-transport",
        start: () => webPushTransport.start(),
        stop: () => webPushTransport.stop(),
        health: () => classifyWebPushTransportHealth(options.configStore, webPushTransport)
    };

    // Tell the alerts what Google said about the FCM credentials. Any FCM delivery proves them; a
    // refusal counts only when no FCM device got the push (one device's 403 is that device's problem).
    const reportPushCredentials = (results: readonly DeliveryResult[]): void => {
        const report = options.reportPushCredentials;
        if (!report) return;
        let delivered = false;
        let refused = false;
        for (const { device, result } of results) {
            if (device.provider !== "fcm") continue;
            if (result.ok) delivered = true;
            else if (isFcmCredentialRefusal(result.error)) refused = true;
        }
        try {
            if (delivered) report(false);
            else if (refused) report(true);
        } catch (error) {
            options.logger.warn(`push: credential alert failed; ${formatSafeErrorMetadata(error)}`);
        }
    };

    const testPush = async (): Promise<TestPushResult> => {
        const liveNotifications = options.configStore.getConfig().notifications;
        const configured =
            (registry.has("fcm") &&
                liveNotifications.fcm.enabled === true &&
                parseServiceAccount(liveNotifications.fcm.serviceAccount ?? null) !== null) ||
            (registry.has("webpush") &&
                liveNotifications.webpush.enabled === true &&
                Boolean(liveNotifications.webpush.vapidPublicKey && liveNotifications.webpush.vapidPrivateKey));
        if (!configured) {
            return { total: 0, sent: 0, failed: 0, errors: [], configured: false };
        }

        const devices = await listAuthorizedDevices(["push:self"]);
        const data = { title: "Gator", body: "Test notification from your Gator server 🐊" };
        const results = await registry.dispatch(devices, {
            type: "test-notification",
            data,
            priority: "high",
            fcmV3Identity: fcmV3IdentityForEvent("test-notification", data, now, randomUuid)
        });
        reportPushCredentials(results);
        const sent = results.filter(result => result.result.ok).length;
        const failed = results.length - sent;
        return {
            total: results.length,
            sent,
            failed,
            errors: failed === 0 ? [] : [TEST_PUSH_FAILURE_MESSAGE],
            configured: true
        };
    };

    const pushMessage = async (type: PushMessageEvent, dto: unknown): Promise<void> => {
        const requiredScopes: readonly DeviceCredentialScope[] =
            type === "message-send-error" ? ["messages:write"] : ["messages:read"];
        const devices = await listAuthorizedDevices(requiredScopes);
        if (devices.length === 0) return;
        // Send errors are state corrections like edits/deletions, not display notifications.
        const priority = type === "new-message" ? "high" : "normal";
        // One size rule for both message events, because FCM refuses a data message over 4,096
        // bytes. An update's long text is emptied instead of cut (see pushPayloadCap.ts).
        // message-deleted and message-send-error are small and go out as they are.
        const data =
            (type === "new-message" || type === "updated-message") && dto !== null && typeof dto === "object"
                ? capMessagePushPayload(
                      dto as Record<string, unknown>,
                      undefined,
                      type === "updated-message" ? "drop" : "shorten"
                  )
                : dto;
        const results = await registry.dispatch(devices, {
            type,
            data,
            priority,
            fcmV3Identity: fcmV3IdentityForEvent(type, data, now, randomUuid)
        });
        reportPushCredentials(results);
        const failed = results.filter(result => !result.result.ok).length;
        if (failed > 0) {
            options.logger.warn(
                `backend: push fanout incomplete; event=${PUSH_MESSAGE_EVENT_LOG_LABELS[type]}; ` +
                    `failedCount=${retainedNotificationLogCount(failed)}; ` +
                    `totalCount=${retainedNotificationLogCount(results.length)}`
            );
        }
    };

    const pushBridgeAlert = async (info: {
        alertType: string;
        title: string;
        body: string;
        providerEpoch: string | null;
    }): Promise<void> => {
        const devices = await listAuthorizedDevices(["server:read"]);
        if (devices.length === 0) return;
        const data = {
            title: info.title,
            body: info.body,
            reason: info.alertType,
            providerEpoch: info.providerEpoch
        };
        const results = await registry.dispatch(devices, {
            type: "rcs-bridge-down",
            data,
            priority: "high",
            fcmV3Identity: fcmV3IdentityForEvent("rcs-bridge-down", data, now, randomUuid)
        });
        reportPushCredentials(results);
    };

    const pushAliasesRemoved = async (aliases: readonly string[]): Promise<void> => {
        const devices = await listAuthorizedDevices(["server:read"]);
        if (devices.length === 0) return;
        const data = { aliases: [...aliases] };
        const results = await registry.dispatch(devices, {
            type: "imessage-aliases-removed",
            data,
            priority: "high",
            fcmV3Identity: fcmV3IdentityForEvent("imessage-aliases-removed", data, now, randomUuid)
        });
        reportPushCredentials(results);
        const failed = results.filter(result => !result.result.ok).length;
        if (failed > 0) {
            options.logger.warn(
                `backend: push fanout incomplete; event=imessage-aliases-removed; ` +
                    `failedCount=${retainedNotificationLogCount(failed)}; ` +
                    `totalCount=${retainedNotificationLogCount(results.length)}`
            );
        }
    };

    const pushNewServer = async (url: string): Promise<void> => {
        // A server-address rotation cannot enter the companion's durable replay queue without
        // retaining the private URL. V3 therefore rejects this FCM path entirely; the approved
        // socket rotation remains authoritative, while legacy V2/Web Push stay compatible.
        const devices = (await listAuthorizedDevices(["server:read"])).filter(
            device => device.provider !== "fcm" || device.pushEncryptionType !== FCM_PUSH_ENCRYPTION_TYPE_V3
        );
        if (devices.length === 0) return;
        const data = { server_address: url };
        const results = await registry.dispatch(devices, {
            type: "new-server",
            data,
            priority: "high"
        });
        reportPushCredentials(results);
    };

    return {
        firebaseSetup,
        webPushMutations,
        fcmFirebaseMutations,
        testPush,
        pushMessage,
        pushBridgeAlert,
        pushNewServer,
        pushAliasesRemoved,
        beginStop,
        services: {
            warmup: warmupService,
            webPushTransport: webPushTransportService
        }
    };
}

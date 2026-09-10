import type { DeviceSummary } from "@bluebubbles/admin-contract";
import type { FCM_PUSH_ENCRYPTION_TYPE, FCM_PUSH_ENCRYPTION_TYPE_V3 } from "@bluebubbles/protocol";

/**
 * Notification domain types.
 *
 * Push is a per-device contract: a device registers with exactly one provider and
 * carries the registration data that provider needs. Modeling `Device` as a
 * discriminated union on `provider` is what lets the server stay provider-agnostic
 * — the legacy `devices` table only knew about FCM tokens.
 */

export type ProviderName = "fcm" | "webpush";

/** A normalized, already-serialized notification ready for any provider. */
export interface NotificationPayload {
    /** Frozen wire event type, e.g. "new-message". */
    type: string;
    /** Already-serialized event data. */
    data: unknown;
    priority: "normal" | "high";
    /** One authenticated lifetime/occurrence shared by every target of this logical FCM event. */
    fcmV3Identity?: {
        occurrenceId: string;
        messageId?: string;
        issuedAt: number;
        expiresAt: number;
    };
}

export interface DeviceBase {
    id: string;
    name: string;
    createdAt: number;
    lastActiveAt?: number;
}

/**
 * Firebase Cloud Messaging — the default for the BlueBubbles app. The device's FCM
 * registration `token` is the send target; the server delivers via the FCM HTTP v1
 * API (service account → OAuth token → v1 endpoint), no `firebase-admin` SDK.
 */
export interface FcmDevice extends DeviceBase {
    provider: "fcm";
    token: string;
    /**
     * Process-memory copy of this device's canonical 32-byte base64url push key. Production
     * persistence encrypts it with the Keychain-backed vault; public projections omit it.
     */
    pushEncryptionKey?: string;
    /** Absent historical key metadata is interpreted only as the explicit V2 compatibility scheme. */
    pushEncryptionType?: typeof FCM_PUSH_ENCRYPTION_TYPE | typeof FCM_PUSH_ENCRYPTION_TYPE_V3;
    /** Monotonic server-acknowledged version of this device's current V3 key. */
    pushEncryptionKeyVersion?: number;
    /** Last accepted rotation request, retained so an acknowledgement retry is idempotent. */
    pushEncryptionRotationId?: string;
    /** Exclusive deadline advertised for client custody of the immediately previous V3 key. */
    pushEncryptionPreviousKeyExpiresAt?: number;
    /** Transient durable credential owner added during fanout; never projected or persisted. */
    pushEncryptionPrincipalId?: string;
}

/** Web Push (VAPID) for browser/PWA/desktop clients. */
export interface WebPushDevice extends DeviceBase {
    provider: "webpush";
    subscription: WebPushSubscription;
}

export interface WebPushSubscription {
    endpoint: string;
    keys: { p256dh: string; auth: string };
}

export type Device = FcmDevice | WebPushDevice;

/** Safe dashboard/API projection: deliberately excludes every push target and encryption key. */
export type { DeviceSummary } from "@bluebubbles/admin-contract";

export function toDeviceSummary(device: Device): DeviceSummary {
    return {
        id: device.id,
        name: device.name,
        provider: device.provider,
        createdAt: device.createdAt,
        ...(device.lastActiveAt == null ? {} : { lastActiveAt: device.lastActiveAt })
    };
}

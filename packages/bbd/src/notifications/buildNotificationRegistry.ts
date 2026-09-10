import type { Logger } from "../core/logger";
import type { NotificationsConfig } from "../config/configSchema";
import { NotificationRegistry } from "./NotificationRegistry";
import { FcmProvider, type FcmFetch } from "./FcmProvider";
import { nodeRs256Signer, type JwtSigner } from "./fcm/sign";
import { parseServiceAccount, type FcmServiceAccount } from "./fcm/serviceAccount";
import { WebPushProvider, type WebPushTransport } from "./WebPushProvider";
import type { Device, FcmDevice, NotificationPayload } from "./types";

/** Injected SDK seams. Absent transports mean that provider can't be enabled. */
export interface NotificationTransports {
    /** `fetch` impl for FCM (defaults to the global). */
    fcmFetch?: FcmFetch;
    /** JWT signer for FCM (defaults to the node-crypto RS256 signer). */
    fcmSign?: JwtSigner;
    /**
     * Live accessor for the FCM service account. The backend wires this to the config
     * store so enabling/changing FCM takes effect without a restart; tests/defaults
     * fall back to reading the static config snapshot.
     */
    fcmCredentials?: () => FcmServiceAccount | null;
    /**
     * Live per-device FCM data-payload encryptor. A null result or absent encryptor makes the
     * provider send only routing metadata, never the private payload in plaintext.
     */
    encryptData?: (
        device: FcmDevice,
        payloadData: unknown,
        eventType: string,
        identity: NotificationPayload["fcmV3Identity"]
    ) => { data: string; encryptionType: string } | null;
    webpush?: WebPushTransport;
    /** Live Web Push enabled-state accessor. Absent callers retain the startup snapshot. */
    webpushEnabled?: () => boolean;
    /**
     * Called when a delivery fails against a permanently-dead target (HTTP 404/410). The backend
     * wires this to the device store's remove so dead tokens/subscriptions are pruned automatically.
     */
    onDeadDevice?: (device: Device) => void | Promise<void>;
}

/**
 * Assemble the provider registry from config.
 *
 * FCM is registered whenever it was enabled at boot (the default — it's the push path
 * for the BlueBubbles app) or when the caller supplies a live credential accessor. The
 * latter leaves a dormant provider ready for first-time setup and later toggles without
 * a restart; every send remains gated by the current credential result. Callers without
 * the accessor retain the startup snapshot behavior. An injected Web Push transport
 * follows the same live-registration rule through its enabled-state accessor. An enabled
 * provider with no transport is skipped with a warning.
 *
 * NOTE on `defaultProvider`: it does NOT route sends — {@link NotificationRegistry.dispatch}
 * always routes each device by its own `device.provider`, since a device registers with exactly
 * one provider. `defaultProvider` is only a startup DIAGNOSTIC: we warn if that provider isn't
 * enabled, hinting at a misconfiguration. It has no dashboard control and changes no delivery.
 */
export function buildNotificationRegistry(
    config: NotificationsConfig,
    logger: Logger,
    transports: NotificationTransports = {}
): NotificationRegistry {
    // Read each injected property exactly once. Callers may supply accessor properties, so reading
    // again while normalizing would let one options object change identities during construction.
    const rawOnDeadDevice = transports.onDeadDevice;
    const rawFcmCredentials = transports.fcmCredentials;
    const rawFcmFetch = transports.fcmFetch;
    const rawFcmSign = transports.fcmSign;
    const rawEncryptData = transports.encryptData;
    const rawWebpush = transports.webpush;
    const rawWebpushEnabled = transports.webpushEnabled;
    const onDeadDevice = typeof rawOnDeadDevice === "function" ? rawOnDeadDevice : undefined;
    const liveFcmCredentials = typeof rawFcmCredentials === "function" ? rawFcmCredentials : undefined;
    const fcmFetch = typeof rawFcmFetch === "function" ? rawFcmFetch : undefined;
    const fcmSign = typeof rawFcmSign === "function" ? rawFcmSign : undefined;
    const encryptData = typeof rawEncryptData === "function" ? rawEncryptData : undefined;
    const webpush = typeof rawWebpush === "function" ? rawWebpush : undefined;
    const webpushEnabled = typeof rawWebpushEnabled === "function" ? rawWebpushEnabled : undefined;

    const registry = new NotificationRegistry(logger, { onDeadDevice });
    const log = logger.child({ component: "buildNotificationRegistry" });

    const fcmEnabledAtBoot = config.fcm.enabled === true;
    if (fcmEnabledAtBoot || liveFcmCredentials) {
        registry.register(
            new FcmProvider({
                // Preserve the original static-caller contract: registration is a boot decision,
                // while clearing or rotating the caller-owned credential field is read per send.
                credentials: liveFcmCredentials ?? (() => parseServiceAccount(config.fcm.serviceAccount ?? null)),
                fetch: fcmFetch ?? globalThis.fetch,
                sign: fcmSign ?? nodeRs256Signer,
                encryptData
            })
        );
    }

    const webpushEnabledAtBoot = config.webpush.enabled === true;
    const defaultProviderAtBoot = config.defaultProvider;
    if (webpush && (webpushEnabledAtBoot || webpushEnabled)) {
        const enabled = webpushEnabled ?? (() => webpushEnabledAtBoot);
        registry.register(
            new WebPushProvider(async (subscription, body, opts) => {
                let available: boolean;
                try {
                    available = enabled() === true;
                } catch {
                    throw new Error("Web Push availability check failed");
                }
                if (!available) throw new Error("Web Push is disabled");
                return webpush(subscription, body, opts);
            })
        );
    } else if (webpushEnabledAtBoot) {
        log.warn("webpush.enabled but no Web Push transport supplied; skipping Web Push provider");
    }

    const defaultProviderAvailable =
        defaultProviderAtBoot === "webpush"
            ? webpushEnabledAtBoot && registry.has("webpush")
            : fcmEnabledAtBoot && registry.has("fcm");
    if (!defaultProviderAvailable) {
        const provider = defaultProviderAtBoot === "webpush" ? "webpush" : "fcm";
        log.warn(`default notification provider unavailable; provider=${provider}`);
    }

    return registry;
}

import { composeAuthenticatedSocketHub, type AuthenticatedSocketHub } from "../api/composeAuthenticatedSocketHub";
import type { Logger } from "../core/logger";
import type { EventBus } from "../core/bus";
import type { ConfigEvents } from "../config/ConfigService";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { DeviceCredentialStore } from "../data/config-db/DeviceCredentialStore";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { isPublicHttpsUrl } from "../networking/webhook";
import {
    composeNotifications,
    type NotificationsComposition,
    type NotificationsCompositionOptions
} from "../notifications/composeNotifications";
import { composeWebhooks, type WebhookComposition } from "../webhooks/composeWebhooks";

export interface BackendDeliveryRuntimeOptions {
    activateRuntimeLogging: () => void;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    /** Stored password changes revoke sockets only when no fixed runtime password overrides them. */
    revokeSharedPasswordSocketsOnPasswordChange: boolean;
    configStore: NotificationsCompositionOptions["configStore"] & Pick<ConfigStore, "secretEnvelopeVault">;
    configService: NotificationsCompositionOptions["configService"];
    readNotificationsConfig: () => NotificationsCompositionOptions["initialConfig"];
    port: number;
    logger: Logger;
    readFirebaseSetupFetch: () => NotificationsCompositionOptions["firebaseSetupFetch"];
    readFcmFetch: () => NotificationsCompositionOptions["fcmFetch"];
    readFcmSign: () => NotificationsCompositionOptions["fcmSign"];
    webPushTestFetch: NotificationsCompositionOptions["webPushTestFetch"];
    webPushTestResolver: NotificationsCompositionOptions["webPushTestResolver"];
    applicationDatabaseConnection: ApplicationDatabaseConnection;
    deviceCredentials: Pick<DeviceCredentialStore, "pushDeviceAuthority" | "serverInstallationId">;
}

export interface BackendDeliveryRuntimeComposition {
    authenticatedSockets: AuthenticatedSocketHub;
    emitToAuthed: AuthenticatedSocketHub["emitToAuthed"];
    emitToDeviceScopes: AuthenticatedSocketHub["emitToDeviceScopes"];
    notifications: NotificationsComposition;
    webhooks: WebhookComposition;
}

/** Compose authenticated socket delivery, runtime logging, Notifications, then Webhooks. */
export function composeBackendDeliveryRuntime(
    options: BackendDeliveryRuntimeOptions
): BackendDeliveryRuntimeComposition {
    const authenticatedSockets = composeAuthenticatedSocketHub();
    const emitToAuthed = authenticatedSockets.emitToAuthed;
    const emitToDeviceScopes = authenticatedSockets.emitToDeviceScopes;
    options.configBus.on("config-changed", changes => {
        if (options.revokeSharedPasswordSocketsOnPasswordChange && changes.some(change => change.key === "password")) {
            authenticatedSockets.disconnectSharedPasswordSockets();
        }
    });

    options.activateRuntimeLogging();

    const notifications = composeNotifications({
        configStore: options.configStore,
        configService: options.configService,
        initialConfig: options.readNotificationsConfig(),
        redirectUri: `http://127.0.0.1:${options.port}/oauth/callback`,
        emitToAuthed,
        emitConfig: emitToAuthed,
        logger: options.logger,
        firebaseSetupFetch: options.readFirebaseSetupFetch(),
        fcmFetch: options.readFcmFetch(),
        fcmSign: options.readFcmSign(),
        readServerInstallationId: () => options.deviceCredentials.serverInstallationId(),
        webPushTestFetch: options.webPushTestFetch,
        webPushTestResolver: options.webPushTestResolver,
        readPushDeviceAuthority: scopes => options.deviceCredentials.pushDeviceAuthority(scopes)
    });

    const webhooks = composeWebhooks({
        connection: options.applicationDatabaseConnection,
        secretEnvelopeVault: options.configStore.secretEnvelopeVault,
        logger: options.logger,
        allow: isPublicHttpsUrl
    });

    return { authenticatedSockets, emitToAuthed, emitToDeviceScopes, notifications, webhooks };
}

/**
 * @bluebubbles/bbd — public surface of the headless backend.
 *
 * The package contains the production daemon, API operations, persistence,
 * messaging, notification, networking, backup, and RCS services as well as the
 * dependency-light core primitives used to run and test them.
 */
export * from "./core/result";
export * from "./core/logger";
export * from "./core/bus";
export * from "./core/lifecycle";
export * from "./host-platform/capabilities";
export * from "./host-platform/electron-adapter";
export * from "./events";

// Phase 2 — config + pluggable notifications
export * from "./config/configSchema";
export * from "./config/ConfigService";
export * from "./data/config-db/ConfigStore";
export * from "./data/config-db/DrizzleConfigStore";
export * as tables from "./data/config-db/tables";
export * from "./notifications/types";
export type { NotificationProvider } from "./notifications/NotificationProvider";
export * from "./notifications/NotificationRegistry";
export { FcmProvider, type FcmFetch, type FcmResponse, type FcmProviderDeps } from "./notifications/FcmProvider";
export { parseServiceAccount, type FcmServiceAccount } from "./notifications/fcm/serviceAccount";
export { nodeRs256Signer, type JwtSigner } from "./notifications/fcm/sign";
export * from "./notifications/fcm/googleOAuth";
export { provisionFirebase, type ProvisionResult } from "./notifications/fcm/firebaseProvisioner";
export { FirebaseSetupService, type SetupState, type SetupStatus } from "./notifications/fcm/FirebaseSetupService";
export { WebPushProvider, type WebPushTransport } from "./notifications/WebPushProvider";
export * from "./notifications/buildNotificationRegistry";

// Phase 3 — read path (read-only chat.db, schema introspection, durable cursor)
export * from "./data/imessage/appleConstants";
export * from "./data/imessage/schema";
export * from "./data/imessage/connection";
export * from "./data/imessage/cursor";
export * from "./data/imessage/MessageReader";
export * from "./data/imessage/ChatReader";
export * from "./data/imessage/HandleReader";
export * from "./data/imessage/AttachmentReader";
export * from "./data/imessage/AttachmentStreamer";
export * from "./api/attachmentRoutes";
export * from "./data/imessage/watcher";
export * from "./data/imessage/IMessageListener";
export * from "./serialize/chatSerializer";
export * from "./serialize/handleSerializer";
export * from "./serialize/attachmentSerializer";
export * from "./api/operations/readOperations";

// Phase 4 — unified API (one service layer -> Fastify + Socket.IO adapters)
export * from "./api/Operation";
export * from "./api/auth";
export * from "./api/execute";
export * from "./api/registry";
export * from "./api/operations/coreOperations";
export * from "./api/fastifyAdapter";
export * from "./api/socketAdapter";
export * from "./api/openapi";
export * from "./api/manualOpenApi";
export * from "./api/openApiDocs";

// Phase 5 — write path + hardened private-API transport (H1)
export * from "./private-api/framing";
export * from "./private-api/transactionManager";
export * from "./private-api/PrivateApiTransport";
export * from "./private-api/call";
export * from "./messaging/appleScriptFallback";
export * from "./messaging/OsascriptRunner";
export * from "./messaging/MessageSender";
export * from "./api/operations/actionOperations";
export * from "./serialize/messageSerializer";

// Contacts (node-mac-contacts behind an injected source)
export * from "./contacts/ContactsService";
export * from "./contacts/MacContactsSource";
export * from "./api/operations/contactsOperations";

// FaceTime + FindMy (fixed narrow Private API commands + local cache)
export * from "./private-api/FaceTimeCallController";
export * from "./private-api/FaceTimeCallStarter";
export * from "./private-api/FaceTimeLinkCreator";
export * from "./findmy/FindMyService";
export * from "./findmy/FindMyDevicesReader";
export * from "./api/operations/facetimeOperations";
export * from "./api/operations/findmyOperations";

// Scheduled messages
export * from "./scheduled/ScheduledMessage";
export * from "./scheduled/DrizzleScheduledMessageStore";
export * from "./scheduled/Scheduler";
export * from "./api/operations/scheduledOperations";

// Webhooks + live message fanout
export * from "./webhooks/Webhook";
export * from "./webhooks/DrizzleWebhookStore";
export * from "./webhooks/WebhookSubscriber";
export * from "./api/operations/webhookOperations";
export * from "./serialize/messageFanout";
export * from "./data/imessage/FileCursorStore";

// Phase 6 — networking + admin API
export * from "./networking/CloudflareDdns";
export * from "./networking/webhook";
export * from "./networking/oauthPkce";
export * from "./api/operations/adminOperations";

// Headless daemon lifecycle + launchd LaunchAgent support
export * from "./host-platform/launchd";
export * from "./bootstrap/daemon";

// Embeddable backend (Electron shell forks this; headless main() calls it too)
export * from "./backend";
export * from "./api/staticUi";

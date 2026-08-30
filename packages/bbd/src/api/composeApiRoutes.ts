import fastifyMultipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import type { ContactsComposition } from "../contacts/composeContacts";
import type { Logger } from "../core/logger";
import type { FirebaseSetupService } from "../notifications/fcm/FirebaseSetupService";
import type { RcsMediaComposition } from "../rcs/composeRcsMedia";
import type { AttachmentReadComposition } from "./composeAttachmentReads";
import type {
    AttachmentWriteComposition,
    AttachmentWriteRouteOptions
} from "./composeAttachmentWrites";
import type { ChatBackgroundComposition } from "./composeChatBackgrounds";
import type { DownloadGrantService } from "./downloadGrant";
import type { AuthConfig } from "./execute";
import { mountFastify } from "./fastifyAdapter";
import { mountFirebaseSetupRoutes } from "./firebaseSetupRoutes";
import { HealthResponseSchema } from "./manualOpenApi";
import { mountLocalOpenApiDocs } from "./openApiDocs";
import type { OperationRegistry } from "./registry";
import { serveStaticUi } from "./staticUi";

// The streamed upload is piped to disk rather than retained in memory. Keep the established
// generous per-file ceiling for large videos while the shared staging owner enforces disk policy.
const ATTACHMENT_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;

export type ApiRouteSurface = "primary" | "api-only";

export interface ApiRoutesCompositionOptions {
    /** Borrowed live registry: later TLS operation registration must be visible at mount time. */
    registry: OperationRegistry;
    logger: Logger;
    auth: AuthConfig;
    downloadGrants: DownloadGrantService;
    attachmentReads: Pick<AttachmentReadComposition, "mountRoutes">;
    attachmentWrites: Pick<AttachmentWriteComposition, "mountRoutes">;
    attachmentWriteOptions: Omit<AttachmentWriteRouteOptions, "auth">;
    rcsMedia: Pick<RcsMediaComposition, "mountRoutes">;
    contacts: Pick<ContactsComposition, "mountAvatarRoutes">;
    chatBackgrounds: Pick<ChatBackgroundComposition, "mountRoutes">;
    firebaseSetup: FirebaseSetupService;
    version: string;
    /** Read at primary-route mount time so a caller-owned BackendOptions object is not frozen early. */
    staticUiDirectory: () => string | undefined;
}

export interface ApiRoutesComposition {
    mount(target: FastifyInstance, surface: ApiRouteSurface): void;
}

/** Compose shared API route policy without taking ownership of any listener or borrowed subsystem. */
export function composeApiRoutes(options: ApiRoutesCompositionOptions): ApiRoutesComposition {
    return {
        mount(target, surface) {
            const primary = surface === "primary";

            // Register multipart before its routes. Oversize files are flagged instead of thrown so
            // the route can clean its staging state and return its reviewed error envelope.
            target.register(fastifyMultipart, {
                throwFileSizeLimit: false,
                limits: { fileSize: ATTACHMENT_UPLOAD_LIMIT, files: 1, fields: 20 }
            });

            // The operation adapter installs default-deny authentication for protected `/api/**`
            // routes. Only the primary listener can accept shell-owned UI/admin capabilities.
            mountFastify(target, options.registry, {
                logger: options.logger,
                auth: options.auth,
                downloadGrants: options.downloadGrants,
                allowUiSession: primary,
                allowLocalAdmin: primary
            });
            options.attachmentReads.mountRoutes(target, options.auth);
            options.attachmentWrites.mountRoutes(target, {
                ...options.attachmentWriteOptions,
                auth: options.auth
            });
            options.rcsMedia.mountRoutes(target, options.auth);
            options.contacts.mountAvatarRoutes(target, options.auth);
            options.chatBackgrounds.mountRoutes(target, options.auth);

            // OAuth, the local-admin OpenAPI document, and the static dashboard are primary-only.
            // TLS and the Zrok target expose only the guarded API/socket/media surfaces.
            if (primary) mountFirebaseSetupRoutes(target, options.firebaseSetup);

            // Public liveness deliberately contains no readiness, uptime, or subsystem details.
            target.get("/api/v1/health", async () => HealthResponseSchema.parse({ ok: true }));

            if (primary) {
                mountLocalOpenApiDocs(target, {
                    registry: options.registry,
                    info: { title: "Gator local REST API", version: options.version },
                    auth: options.auth
                });
                const staticUiDirectory = options.staticUiDirectory();
                if (staticUiDirectory) serveStaticUi(target, staticUiDirectory);
            }
        }
    };
}

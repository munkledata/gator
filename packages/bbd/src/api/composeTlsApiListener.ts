import { API_ROUTER_OPTIONS } from "./routerPolicy";
import Fastify, { type FastifyServerOptions } from "fastify";
import type { Server as SocketServer } from "socket.io";
import type { Logger } from "../core/logger";
import type { TlsMaterial } from "../networking/CertificateService";
import { closeTlsListenerResources, type TlsListenerHandle } from "../networking/TlsListenerService";
import type { ApiRoutesComposition } from "./composeApiRoutes";
import type { AuthenticatedSocketHub } from "./composeAuthenticatedSocketHub";
import type { AuthConfig } from "./execute";
import type { OperationRegistry } from "./registry";
import { mountSocket, type SocketOperationOwner } from "./socketAdapter";
import { createPolicySocketServer } from "./socketPolicy";
import { closeSocketServer } from "./closeSocketServer";

export interface TlsApiListenerOptions {
    bodyLimit: number;
    connectionTimeout: number;
    requestTimeout: number;
    keepAliveTimeout: number;
    frameworkErrors: NonNullable<FastifyServerOptions["frameworkErrors"]>;
    routes: Pick<ApiRoutesComposition, "mount">;
    /** Borrowed live registry; operations registered before listener start remain visible. */
    registry: OperationRegistry;
    auth: AuthConfig;
    sockets: Pick<AuthenticatedSocketHub, "attach" | "detach">;
    logger: Logger;
}

export interface TlsApiListenerComposition {
    createListener: (material: TlsMaterial) => TlsListenerHandle;
}

/** Compose the API-only HTTPS listener factory borrowed by the TLS lifecycle owner. */
export function composeTlsApiListener(options: TlsApiListenerOptions): TlsApiListenerComposition {
    const createListener = (material: TlsMaterial): TlsListenerHandle => {
        // Keep construction synchronous: Fastify/Node is the final key/certificate validation
        // boundary, and TlsListenerService must be able to fall back before attempting a bind.
        const app = Fastify({
            routerOptions: API_ROUTER_OPTIONS,
            https: { key: material.key, cert: material.cert },
            bodyLimit: options.bodyLimit,
            frameworkErrors: options.frameworkErrors,
            connectionTimeout: options.connectionTimeout,
            requestTimeout: options.requestTimeout,
            keepAliveTimeout: options.keepAliveTimeout
        });
        options.routes.mount(app, "api-only");

        // These fields belong to this exact listener handle. A fallback or later generation must
        // never share cancellation or Socket.IO ownership with an older handle.
        let socketIo: SocketServer | null = null;
        let socketOperations: SocketOperationOwner | null = null;
        let closeRequested = false;

        return {
            async listen(listenOptions) {
                await app.listen(listenOptions);
                // An early close can settle while Fastify is still binding. Do not publish a late
                // Socket.IO owner after stop admission; the lifecycle owner performs a fresh close.
                if (closeRequested) {
                    await app.close();
                    throw Object.assign(new Error("TLS listener start was cancelled"), {
                        code: "TLS_START_CANCELLED"
                    });
                }

                const address = app.server.address();
                socketIo = createPolicySocketServer(app.server, {
                    listener: "tls",
                    logger: options.logger,
                    maxHttpBufferSize: options.bodyLimit
                });
                options.sockets.attach("tls", socketIo);
                socketOperations = mountSocket(socketIo, options.registry, {
                    logger: options.logger,
                    auth: options.auth
                });
                return address && typeof address === "object" ? address.port : listenOptions.port;
            },
            setSecureContext(nextMaterial) {
                const server = app.server as {
                    setSecureContext?: (secureContext: { key: string; cert: string }) => void;
                };
                if (typeof server.setSecureContext !== "function") {
                    throw new Error("TLS listener does not support secure-context reload");
                }
                server.setSecureContext({ key: nextMaterial.key, cert: nextMaterial.cert });
            },
            async close() {
                closeRequested = true;
                const ownedSocketIo = socketIo;
                const admittedSocketOperations = socketOperations;
                admittedSocketOperations?.closeAdmission();
                socketIo = null;
                socketOperations = null;
                if (ownedSocketIo !== null) options.sockets.detach("tls", ownedSocketIo);

                // The helper begins and observes both independent cleanup boundaries before
                // reducing either failure to its fixed TLS listener error.
                const outcomes = await Promise.allSettled([
                    closeTlsListenerResources(
                        ownedSocketIo ? { close: () => closeSocketServer(ownedSocketIo) } : null,
                        app
                    ),
                    admittedSocketOperations?.drain() ?? Promise.resolve()
                ]);
                if (outcomes.some(outcome => outcome.status === "rejected")) {
                    throw new Error("TLS API listener shutdown did not complete");
                }
            }
        };
    };

    return { createListener };
}

import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { ApiRoutesComposition } from "./composeApiRoutes";
import type { AuthenticatedSocketHub } from "./composeAuthenticatedSocketHub";
import type { AuthConfig } from "./execute";
import type { OperationRegistry } from "./registry";
import { mountSocket, type SocketOperationOwner } from "./socketAdapter";
import { createPolicySocketServer } from "./socketPolicy";

type TunnelApiPhase = "new" | "starting" | "running" | "stopping" | "stopped" | "failed";

export interface TunnelApiListenerOptions {
    bodyLimit: number;
    connectionTimeout: number;
    requestTimeout: number;
    keepAliveTimeout: number;
    frameworkErrors: NonNullable<FastifyServerOptions["frameworkErrors"]>;
    /** Borrowed live registry; operations registered before service start must remain visible. */
    registry: OperationRegistry;
    auth: AuthConfig;
    sockets: Pick<AuthenticatedSocketHub, "attach" | "current" | "detach">;
    logger: Logger;
}

export interface TunnelApiListenerComposition {
    service: Service;
    /** Attach the shared route policy once, after its later dependencies have been composed. */
    attachRoutes(routes: Pick<ApiRoutesComposition, "mount">): void;
    /** Historical Zrok target semantics depend only on whether a positive port was retained. */
    backendTarget(): string | null;
}

/** Own the loopback-only API listener that is exposed through the Zrok process. */
export function composeTunnelApiListener(
    options: TunnelApiListenerOptions
): TunnelApiListenerComposition {
    let routes: Pick<ApiRoutesComposition, "mount"> | null = null;
    let routesAttachmentConsumed = false;
    let app: FastifyInstance | null = null;
    let port = 0;
    let phase: TunnelApiPhase = "new";
    let stopPromise: Promise<void> | null = null;
    let socketOperations: SocketOperationOwner | null = null;

    const service: Service = {
        name: "tunnel-api",
        async start() {
            phase = "starting";
            try {
                const attachedRoutes = routes;
                if (attachedRoutes === null) throw new Error("tunnel API routes are unavailable");

                app = Fastify({
                    bodyLimit: options.bodyLimit,
                    frameworkErrors: options.frameworkErrors,
                    connectionTimeout: options.connectionTimeout,
                    requestTimeout: options.requestTimeout,
                    keepAliveTimeout: options.keepAliveTimeout
                });
                attachedRoutes.mount(app, "api-only");
                await app.listen({ port: 0, host: "127.0.0.1" });
                const address = app.server.address();
                const boundPort = address && typeof address === "object" ? address.port : 0;
                port = boundPort;
                const socketIo = createPolicySocketServer(app.server, {
                    listener: "tunnel",
                    logger: options.logger,
                    maxHttpBufferSize: options.bodyLimit
                });
                options.sockets.attach("tunnel", socketIo);
                socketOperations = mountSocket(socketIo, options.registry, {
                    logger: options.logger,
                    auth: options.auth
                });
                options.logger.info("backend: listener started; listener=tunnel");
                phase = boundPort > 0 ? "running" : "failed";
            } catch (error) {
                phase = "failed";
                throw error;
            }
        },
        stop() {
            if (stopPromise) return stopPromise;
            const admittedSocketOperations = socketOperations;
            admittedSocketOperations?.closeAdmission();
            phase = "stopping";
            stopPromise = (async () => {
                try {
                    const socketIo = options.sockets.current("tunnel");
                    if (socketIo !== null) options.sockets.detach("tunnel", socketIo);
                    const socketClose = new Promise<void>((resolve, reject) => {
                        if (socketIo === null) {
                            resolve();
                            return;
                        }
                        try {
                            socketIo.close(error => error ? reject(error) : resolve());
                        } catch (error) {
                            reject(error);
                        }
                    });
                    const outcomes = await Promise.allSettled([
                        socketClose,
                        app?.close() ?? Promise.resolve(),
                        admittedSocketOperations?.drain() ?? Promise.resolve()
                    ]);
                    if (outcomes.some(outcome => outcome.status === "rejected")) {
                        throw new Error("tunnel API listener shutdown did not complete");
                    }
                } finally {
                    phase = "stopped";
                }
            })();
            return stopPromise;
        },
        health: () => {
            const currentPhase = phase;
            if (currentPhase === "starting") {
                return {
                    ok: false,
                    detail: "tunnel API listener is starting",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (currentPhase === "stopping") {
                return {
                    ok: false,
                    detail: "tunnel API listener is stopping",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (
                currentPhase === "running" &&
                app !== null &&
                app.server.listening &&
                port > 0 &&
                options.sockets.current("tunnel") !== null
            ) {
                return {
                    ok: true,
                    detail: "tunnel API listener is accepting connections",
                    classification: { state: "healthy", requirement: "required" }
                };
            }
            return {
                ok: false,
                detail: "tunnel API listener is unavailable",
                classification: { state: "unhealthy", requirement: "required" }
            };
        }
    };

    return {
        service,
        attachRoutes(nextRoutes) {
            if (routesAttachmentConsumed) throw new Error("tunnel API routes are already attached");
            routesAttachmentConsumed = true;
            if (typeof nextRoutes?.mount !== "function") {
                throw new TypeError("tunnel API routes are unavailable");
            }
            routes = nextRoutes;
        },
        backendTarget: () => (port > 0 ? `127.0.0.1:${port}` : null)
    };
}
